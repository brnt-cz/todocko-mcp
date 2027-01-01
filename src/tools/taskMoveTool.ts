import { hash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  SQLITE_TRUE,
  type EvoluInstance,
  getAppOwnerId,
  getAppSyncState,
  getProjectEvolu,
  getProjectSyncState,
  stopUsingSharedOwner,
  useSharedOwner,
} from "../evolu.js";
import { waitForOwnerSynced } from "../attachmentShards.js";
import { assertCopyCanNumberTasks } from "../utils/syncFreshness.js";
import { handleTaskTool } from "./tasks.js";
import { handleSharedTool } from "./shared.js";
import { handleWorklogTool } from "./worklogs.js";
import { handleTaskCommentTool } from "./taskComments.js";
import { handleChecklistItemTool } from "./checklistItems.js";
import { handleAttachmentTool } from "./attachments.js";
import { handleTaskLinkTool } from "./taskLinks.js";
import { handleTagTool } from "./tags.js";
import { sanitizeAttachmentFilename, effectiveCreatedAt, nextTaskCode, withTaskCodeLock } from "./pure.js";
import { resolveSharedOwner, loadSharedProjectRef } from "./sharedAccess.js";
import { decideMove, moveRefusalMessage, assigneeAfterMove, type TaskLocation } from "./taskMove.js";
import {
  subtreeInOrder,
  partitionLinks,
  describeLosses,
  missingFromCopy,
  type LinkRow,
  type MoveLosses,
  type TaskContent,
} from "./taskMovePlan.js";

/**
 * Přesun úkolu mezi instancemi. (TODO-525)
 *
 * Rozhodovací vrstva (`taskMove.ts`) je tu od 3.13.0 a uměla jen odmítat.
 * Tohle je ta druhá půlka: přenést řádky. Čekala na TODO-516, protože
 * kaskády mazání se mezi instancemi lišily přesně v tom, co přesun
 * potřebuje; to je od PR #529 v aplikaci sjednocené.
 *
 * ## Proč se to skládá z volání ostatních nástrojů
 *
 * Zápis by šlo udělat přímo přes Evolu, jenže zakládání úkolu nese odvození
 * kódu pod zámkem, kontrolu tarifu, zápis do historie a u sdílené instance
 * povinné `{ owner }`. Tři z těch čtyř věcí se dají zapomenout tiše. Tenhle
 * modul proto nic z toho neopakuje a volá `handle*Tool` jako kdokoliv jiný.
 *
 * ## Pořadí, na kterém záleží
 *
 * Nejdřív se postaví kopie, teprve potom se maže zdroj. Když kopírování
 * selže uprostřed, uklidí se to, co vzniklo v cíli, a **zdroj zůstane**:
 * polovina úkolu v cizím projektu je horší než neúspěšný přesun.
 *
 * "The copy exists" is checked, not assumed (TODO-553). Three things have to
 * hold before the source goes: both ends were in step with the relay before
 * anything was read, the target reads back with everything the source has, and
 * the relay has taken the copy. A mutation reports success even when the relay
 * later refuses it, so without the last one a copy could exist on this machine
 * only.
 */

export const taskMoveTools: Tool[] = [
  {
    name: "td_move_task",
    description:
      "Move a task (and its subtasks) to another project, including between the personal and a shared project. " +
      "Carries worklogs, comments, checklist items, tags, links and attachments; reports what could not come along. " +
      "Between instances the task gets a new id, and the source is deleted only after the copy has been verified. " +
      "Every row is copied one by one, so a task with many of them takes a while; do not retry before it answers.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task to move (personal or shared)" },
        sourceSharedOwnerId: {
          type: "string",
          description: "Shared project the task is in now. Omit for a personal task.",
        },
        targetProjectId: { type: "string", description: "Project id in the target instance" },
        targetSharedOwnerId: {
          type: "string",
          description: "Shared project to move into. Omit to move into a personal project.",
        },
        ownerSecret: { type: "string", description: "Only when the shared project is not in your references" },
      },
      required: ["taskId", "targetProjectId"],
    },
  },
];

interface MoveArgs {
  taskId: string;
  sourceSharedOwnerId?: string;
  targetProjectId: string;
  targetSharedOwnerId?: string;
  ownerSecret?: string;
}

/** What names a shared project to the shared tools. */
interface SharedArgs {
  sharedOwnerId: string;
  ownerSecret?: string;
}

/** Live rows of one instance, already narrowed to one shared owner. */
type Rows = (table: string, columns: string[]) => Promise<any[]>;

interface SideInfo {
  location: TaskLocation;
  rows: Rows;
  /** Set for a shared project only. */
  shared: SharedArgs | null;
  memberIds?: string[];
}

type Handler = (name: string, args: Record<string, unknown>, evolu: EvoluInstance) => Promise<unknown>;

const TASK_COLUMNS = [
  "id", "projectId", "parentTaskId", "title", "name", "description", "status", "priority",
  "deadline", "scheduledDate", "assigneeId", "estimate", "completedAt", "isOnProduction",
  "isBlocked", "blockedReason", "deploymentStageId", "position", "createdAt", "originalCreatedAt",
  "sprintNumber", "recurrenceType", "recurrenceInterval", "recurrenceEndDate", "recurrenceDay",
];

function personalReader(evolu: EvoluInstance): Rows {
  return async (table, columns) => {
    const query = evolu.createQuery((db: any) =>
      db.selectFrom(table).select(columns).where("isDeleted", "is not", SQLITE_TRUE),
    );
    return ((await evolu.loadQuery(query)) as any[]) ?? [];
  };
}

function sharedReader(ownerId: string): Rows {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  return async (table, columns) => {
    const query = projectEvolu.createQuery((db: any) =>
      db.selectFrom(table).select([...columns, "ownerId"]).where("isDeleted", "is not", SQLITE_TRUE).where("ownerId", "=", ownerId),
    );
    const all = ((await projectEvolu.loadQuery(query)) as any[]) ?? [];
    // Filtrace ownerem je povinná: instance drží všechny sdílené projekty
    // vedle sebe a bez ní by se stěhovaly cizí řádky.
    return all.filter((r) => (r.ownerId as string) === ownerId);
  };
}

export async function handleTaskMoveTool(
  name: string,
  args: Record<string, unknown>,
  evolu: EvoluInstance,
): Promise<unknown> {
  if (name !== "td_move_task") return undefined;
  const moveArgs = args as unknown as MoveArgs;
  if (!moveArgs.taskId) throw new Error("taskId is required");
  if (!moveArgs.targetProjectId) throw new Error("targetProjectId is required");
  // A move takes a while and a client that gave up waiting tries again. The
  // second call must find the source gone, not make a second copy of it.
  return withTaskCodeLock(`move:${moveArgs.taskId}`, () => moveTask(evolu, moveArgs));
}

/**
 * Run a tool of the side's own instance.
 *
 * Handlers answer `undefined` for a name they do not know. The move used to
 * send link and tag tools to the task handler, got that `undefined` back and
 * counted the row as moved. (TODO-553)
 */
async function callTool(
  evolu: EvoluInstance,
  side: SideInfo,
  tool: { personal: [Handler, string]; shared: string },
  payload: Record<string, unknown>,
): Promise<any> {
  const [handler, name] = side.shared ? [handleSharedTool as Handler, tool.shared] : tool.personal;
  const result = await handler(name, { ...side.shared, ...payload }, evolu);
  if (result === undefined) throw new Error(`${name} is not a tool of its handler`);
  return result;
}

async function moveTask(evolu: EvoluInstance, args: MoveArgs) {
  // --- Odkud a kam --------------------------------------------------------
  const source = await describeSource(evolu, args);
  const target = await describeTarget(evolu, args);

  const decision = decideMove(source.location, target.location);
  if (!decision.ok) throw new Error(moveRefusalMessage(decision.reason));

  // Uvnitř jedné instance se nic nestěhuje, jen se přepíše projekt.
  if (!decision.plan.crossesInstances) {
    return withinInstance(evolu, args, source);
  }

  // Neither end may be read half synced: a comment that has not arrived yet
  // would be deleted with the source without ever having been copied.
  await assertInStep(source, "source");
  await assertInStep(target, "target");

  // --- Co se stěhuje ------------------------------------------------------
  const tasks = await source.rows("task", TASK_COLUMNS);
  const movingIds = subtreeInOrder(tasks.map((t) => ({ id: t.id as string, parentTaskId: t.parentTaskId as string | null })), args.taskId);
  const byId = new Map(tasks.map((t) => [t.id as string, t]));
  const root = byId.get(args.taskId);
  if (!root) throw new Error("Task not found in the source project");

  const links = await source.rows("taskLink", ["id", "sourceTaskId", "targetTaskId", "linkType"]);
  const { carried, dropped } = partitionLinks(links as LinkRow[], movingIds);

  // Read in full before the first write, so an attachment that cannot be read
  // stops the move while there is still nothing to clean up.
  const content = await readContent(evolu, source, movingIds);
  const unreadable = [...content.values()].flatMap((c) => c.unreadable);
  if (unreadable.length > 0) {
    throw new Error(
      `Move refused, nothing was changed: the content of ${unreadable.length} attachment(s) cannot be read ` +
        `(${unreadable.join(", ")}). It may not have synced yet, so try again later. ` +
        "If the content is really gone, delete the attachment first.",
    );
  }

  const losses: MoveLosses = {
    droppedLinks: dropped.length,
    droppedEmptyAttachments: 0,
    droppedAssignees: 0,
    droppedAuthors: 0,
    droppedDeploymentStages: movingIds.filter((id) => byId.get(id)!.deploymentStageId).length,
    droppedTags: [],
    detachedFromParent: Boolean(root.parentTaskId) && !movingIds.includes(root.parentTaskId as string),
    mentionsNotCarried: target.location.kind === "shared",
  };

  // --- 1. Kopie v cíli ----------------------------------------------------
  const idMap = new Map<string, string>();
  const created: string[] = [];
  let moved: Awaited<ReturnType<typeof copyRelated>>;
  try {
    for (const id of movingIds) {
      const row = byId.get(id)!;
      const parentId = row.parentTaskId as string | null;
      const assignee = assigneeAfterMove(source.location, target.location, row.assigneeId as string | null, {
        // Překlad identity mezi jmennými soustavami tenhle server neumí
        // (osobní `user.id` proti AppOwner id), takže přiřazení padá.
        translated: null,
        targetMemberIds: target.memberIds,
      });
      if (row.assigneeId && !assignee) losses.droppedAssignees++;

      const newId = await createInTarget(evolu, args, target, {
        ...row,
        parentTaskId: parentId ? idMap.get(parentId) ?? null : null,
        assigneeId: assignee,
      });
      created.push(newId);
      idMap.set(id, newId);
    }

    // --- 2. Navázaná data -------------------------------------------------
    moved = await copyRelated(evolu, args, target, idMap, content, carried, losses);

    // --- 3. Ověření -------------------------------------------------------
    await verifyCopy(evolu, source, target, idMap, content, byId, carried, losses);
  } catch (error) {
    const left = await rollback(evolu, target, created);
    throw new Error(
      `Move aborted, nothing was deleted: ${(error as Error).message}. ` +
        (left.length === 0
          ? `${created.length} task(s) created in the target were removed again.`
          : `These copies in the target could not be removed, delete them by hand: ${left.join(", ")}.`),
      { cause: error },
    );
  }

  // --- 4. Teprve teď zdroj ------------------------------------------------
  // From here on the copy is complete, so a refused delete is not a failed
  // move. Saying so matters: an error would read as "try again" and that would
  // make another copy. The app reports it the same way. (app TODO-532)
  const leftBehind: string[] = [];
  for (const id of [...movingIds].reverse()) {
    try {
      await deleteInSource(evolu, source, id);
    } catch {
      leftBehind.push(id);
    }
  }

  const note = [
    describeLosses(losses),
    leftBehind.length > 0
      ? `The copy is complete, but ${leftBehind.length} source task(s) could not be deleted: ${leftBehind.join(", ")}. Delete them, do not move again.`
      : "",
  ].filter(Boolean).join(" ");
  return {
    success: true,
    newTaskId: idMap.get(args.taskId),
    movedTasks: idMap.size,
    ...moved,
    ...(leftBehind.length > 0 ? { sourceLeftBehind: leftBehind } : {}),
    ...(note ? { note } : {}),
  };
}

async function describeSource(evolu: EvoluInstance, args: MoveArgs): Promise<SideInfo> {
  const side = args.sourceSharedOwnerId
    ? await sharedSide(args, args.sourceSharedOwnerId)
    : { rows: personalReader(evolu), shared: null, ref: null };
  const task = (await side.rows("task", ["id", "projectId"])).find((t) => (t.id as string) === args.taskId);
  if (!task) {
    throw new Error(
      side.shared
        ? "Task not found in that shared project"
        : "Task not found. For a task in a shared project pass sourceSharedOwnerId.",
    );
  }
  return { ...side, location: locationOf(side, (task.projectId as string) ?? null) };
}

async function describeTarget(evolu: EvoluInstance, args: MoveArgs): Promise<SideInfo> {
  if (!args.targetSharedOwnerId) {
    return { rows: personalReader(evolu), shared: null, location: { kind: "personal", projectId: args.targetProjectId } };
  }
  const side = await sharedSide(args, args.targetSharedOwnerId);
  const members = (await handleSharedTool("td_list_shared_members", { ...side.shared }, evolu)) as any;
  return {
    ...side,
    location: locationOf(side, args.targetProjectId),
    memberIds: ((members?.members ?? []) as any[]).map((m) => m.userAppOwnerId as string),
  };
}

type SharedRef = Awaited<ReturnType<typeof loadSharedProjectRef>>;

async function sharedSide(args: MoveArgs, sharedOwnerId: string) {
  const shared: SharedArgs = { sharedOwnerId, ...(args.ownerSecret ? { ownerSecret: args.ownerSecret } : {}) };
  const owner = await resolveSharedOwner(shared, "write");
  return { rows: sharedReader(owner.id as string), shared, ref: await loadSharedProjectRef(sharedOwnerId) };
}

function locationOf(side: { shared: SharedArgs | null; ref: SharedRef }, projectId: string | null): TaskLocation {
  if (!side.shared) return { kind: "personal", projectId };
  return {
    kind: "shared",
    sharedOwnerId: side.shared.sharedOwnerId,
    projectId: projectId as string,
    isOwner: side.ref?.isOwner === true,
    permission: side.ref?.permission ?? "read",
  };
}

/** Whether the relay and this machine hold the same data for one side. */
async function isInStep(side: SideInfo): Promise<boolean> {
  if (!side.shared) {
    const ownerId = getAppOwnerId();
    return ownerId !== null && (await waitForOwnerSynced(ownerId, undefined, getAppSyncState()));
  }
  const owner = await resolveSharedOwner(side.shared, "read");
  // The tools give the owner up after every call, so it is registered again
  // for as long as the answer takes.
  useSharedOwner(owner);
  try {
    return await waitForOwnerSynced(owner.id as string, undefined, getProjectSyncState());
  } finally {
    stopUsingSharedOwner(owner);
  }
}

async function assertInStep(side: SideInfo, label: string): Promise<void> {
  if (await isInStep(side)) return;
  throw new Error(
    `Move refused, nothing was changed: the ${label} project is not in sync with the relay, ` +
      "so the task might be incomplete here. Check td_sync_status and try again.",
  );
}

/**
 * Přesun uvnitř jedné instance: jen jiný projekt, nic se nekopíruje.
 *
 * The whole subtree goes, or the subtasks would stay behind without a parent,
 * and it takes codes of the target project. Same as the app's
 * `moveTaskToProject`. (TODO-553)
 */
async function withinInstance(evolu: EvoluInstance, args: MoveArgs, source: SideInfo) {
  const projectId = args.targetProjectId;
  const project = (await source.rows("project", ["id", "code"])).find((p) => (p.id as string) === projectId);
  if (!project) throw new Error("Project not found");

  const lockKey = source.shared ? `shared:${source.shared.sharedOwnerId}:${projectId}` : `personal:${projectId}`;
  const codes = await withTaskCodeLock(lockKey, async () => {
    const tasks = await source.rows("task", ["id", "projectId", "parentTaskId", "title"]);
    const movingIds = subtreeInOrder(tasks.map((t) => ({ id: t.id as string, parentTaskId: t.parentTaskId as string | null })), args.taskId);
    if (project.code && !source.shared) {
      await assertCopyCanNumberTasks({
        evolu: evolu as unknown as Parameters<typeof assertCopyCanNumberTasks>[0]["evolu"],
        ownerId: getAppOwnerId(),
        mnemonic: process.env.TODOCKO_MNEMONIC,
      });
    }
    const titles = tasks.filter((t) => (t.projectId as string) === projectId).map((t) => t.title as string);
    const plan = movingIds.map((id) => {
      if (!project.code) return { id, title: undefined };
      const title = nextTaskCode(project.code as string, titles);
      titles.push(title);
      return { id, title };
    });
    // Children first: if one is refused, the root is still in the old project
    // and calling the tool again finishes the job.
    for (const { id, title } of [...plan].reverse()) {
      await callTool(evolu, source, { personal: [handleTaskTool, "td_update_task"], shared: "td_update_shared_task" }, {
        id,
        moveTo: { projectId, title },
      });
    }
    return plan;
  });

  const after = new Map((await source.rows("task", ["id", "projectId"])).map((t) => [t.id as string, t.projectId as string]));
  const stayed = codes.filter(({ id }) => after.get(id) !== projectId);
  if (stayed.length > 0) throw new Error(`The move was not stored for ${stayed.length} task(s): ${stayed.map((t) => t.id).join(", ")}`);

  return {
    success: true,
    newTaskId: args.taskId,
    movedTasks: codes.length,
    ...(codes[0]?.title ? { taskCode: codes[0].title } : {}),
    note: "Same instance: the task kept its id and its history.",
  };
}

async function createInTarget(evolu: EvoluInstance, args: MoveArgs, target: SideInfo, row: any): Promise<string> {
  const payload = {
    projectId: args.targetProjectId,
    name: (row.name as string) ?? undefined,
    description: (row.description as string)?.trim() || undefined,
    status: (row.status as string) ?? undefined,
    priority: (row.priority as string) ?? undefined,
    deadline: (row.deadline as string) ?? undefined,
    scheduledDate: (row.scheduledDate as string) ?? undefined,
    estimate: (row.estimate as number) ?? undefined,
    completedAt: (row.completedAt as string) ?? undefined,
    isOnProduction: row.isOnProduction === SQLITE_TRUE ? true : undefined,
    isBlocked: row.isBlocked === SQLITE_TRUE ? true : undefined,
    blockedReason: (row.blockedReason as string) ?? undefined,
    sprintNumber: (row.sprintNumber as number) ?? undefined,
    parentTaskId: (row.parentTaskId as string) ?? undefined,
    // Kód se v cíli odvozuje znovu: patří projektu, ne úkolu. Jinak by
    // podúkol `OSB-3` seděl v projektu `SDL`.
    recurrenceType: (row.recurrenceType as string) ?? undefined,
    recurrenceInterval: (row.recurrenceInterval as number) ?? undefined,
    recurrenceEndDate: (row.recurrenceEndDate as string) ?? undefined,
    recurrenceDay: row.recurrenceDay ?? undefined,
    ...(row.assigneeId ? { assigneeId: row.assigneeId as string } : {}),
    copyOf: { position: (row.position as number) ?? 0, createdAt: effectiveCreatedAt(row) },
  };
  const result = await callTool(
    evolu,
    target,
    { personal: [handleTaskTool, "td_create_task"], shared: "td_create_shared_task" },
    payload,
  );
  if (!result.taskId) throw new Error("The target refused to create the task");
  return result.taskId as string;
}

/** Removes the copies again; returns the ids it could not remove. */
async function rollback(evolu: EvoluInstance, target: SideInfo, created: string[]): Promise<string[]> {
  const left: string[] = [];
  for (const id of [...created].reverse()) {
    try {
      await callTool(evolu, target, { personal: [handleTaskTool, "td_delete_task"], shared: "td_delete_shared_task" }, { id });
    } catch {
      // Úklid je best effort: hlavní zpráva je, že zdroj zůstal.
      left.push(id);
    }
  }
  return left;
}

async function deleteInSource(evolu: EvoluInstance, source: SideInfo, id: string) {
  await callTool(evolu, source, { personal: [handleTaskTool, "td_delete_task"], shared: "td_delete_shared_task" }, { id });
}

/** One task's children as they are copied, compared and counted. */
interface TaskChildren extends TaskContent {
  /** Base64 by position in `attachments`. Kept out of the comparison. */
  files: { filename: string; mimeType: string; base64: string }[];
  emptyFiles: string[];
  unreadable: string[];
  tagColors: Map<string, string>;
  authored: number;
}

async function readContent(evolu: EvoluInstance, side: SideInfo, taskIds: readonly string[]): Promise<Map<string, TaskChildren>> {
  const out = new Map<string, TaskChildren>(
    taskIds.map((id) => [id, {
      worklogs: [], comments: [], checklist: [], attachments: [], tags: [],
      files: [], emptyFiles: [], unreadable: [], tagColors: new Map(), authored: 0,
    }]),
  );
  const childRows = async (table: string, columns: string[]) =>
    (await side.rows(table, ["id", "taskId", "createdAt", ...columns]))
      .filter((r) => out.has(r.taskId as string))
      // Comments are listed by the time they were written, and the copies get
      // that from the order they are created in.
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

  for (const w of await childRows("worklog", ["userId", "durationMinutes", "description", "loggedAt"])) {
    const task = out.get(w.taskId as string)!;
    task.worklogs.push({ durationMinutes: w.durationMinutes, description: w.description || null, loggedAt: w.loggedAt });
    if (w.userId) task.authored++;
  }
  for (const c of await childRows("taskComment", ["userId", "content"])) {
    if (!(c.content as string | null)?.trim()) continue;
    const task = out.get(c.taskId as string)!;
    task.comments.push({ content: c.content });
    if (c.userId) task.authored++;
  }
  for (const i of await childRows("checklistItem", ["title", "isChecked", "position"])) {
    if (!i.title) continue;
    out.get(i.taskId as string)!.checklist.push({ title: i.title, isChecked: i.isChecked === SQLITE_TRUE, position: i.position ?? 0 });
  }
  for (const a of await childRows("attachment", ["filename", "mimeType", "size"])) {
    const task = out.get(a.taskId as string)!;
    // As the copy will be stored, or an older raw name would read as a file
    // that did not arrive. (TODO-112)
    const filename = sanitizeAttachmentFilename((a.filename as string) ?? "");
    if (a.size === 0) {
      task.emptyFiles.push(filename);
      continue;
    }
    // The download tool knows every place content can be in: chunks here, a
    // shard still on the relay, or the old column. Reading the local chunks
    // alone lost every attachment uploaded on another device. (TODO-553)
    const file = await callTool(
      evolu,
      side,
      { personal: [handleAttachmentTool, "td_download_attachment"], shared: "td_download_shared_attachment" },
      { id: a.id },
    );
    if (!file.data) {
      task.unreadable.push(filename);
      continue;
    }
    const mimeType = (a.mimeType as string) ?? "application/octet-stream";
    task.files.push({ filename, mimeType, base64: file.data as string });
    task.attachments.push({ filename, mimeType, sha256: hash("sha256", file.data as string) });
  }
  const tags = new Map((await side.rows("tag", ["id", "name", "color"])).map((t) => [t.id as string, t]));
  for (const tt of await childRows("taskTag", ["tagId"])) {
    const tag = tags.get(tt.tagId as string);
    const task = out.get(tt.taskId as string)!;
    if (!tag || task.tags.includes(tag.name as string)) continue;
    task.tags.push(tag.name as string);
    task.tagColors.set(tag.name as string, (tag.color as string) ?? "#888888");
  }
  return out;
}

async function copyRelated(
  evolu: EvoluInstance,
  args: MoveArgs,
  target: SideInfo,
  idMap: Map<string, string>,
  content: Map<string, TaskChildren>,
  carriedLinks: LinkRow[],
  losses: MoveLosses,
) {
  const moved = { movedWorklogs: 0, movedComments: 0, movedChecklistItems: 0, movedAttachments: 0, movedTags: 0, movedLinks: 0 };
  const tagIds = new Map<string, string>();

  for (const [oldId, children] of content) {
    const taskId = idMap.get(oldId)!;
    // `userId: null`, as the app does: the two instances name people
    // differently, and leaving it out would sign somebody else's work with
    // the name of whoever moves the task.
    losses.droppedAuthors += children.authored;
    for (const worklog of children.worklogs) {
      await callTool(evolu, target, { personal: [handleWorklogTool, "td_add_worklog"], shared: "td_add_shared_worklog" }, { taskId, ...worklog, userId: null, copied: true });
      moved.movedWorklogs++;
    }
    for (const comment of children.comments) {
      await callTool(evolu, target, { personal: [handleTaskCommentTool, "td_create_task_comment"], shared: "td_create_shared_task_comment" }, { taskId, ...comment, userId: null });
      moved.movedComments++;
    }
    for (const item of children.checklist) {
      await callTool(evolu, target, { personal: [handleChecklistItemTool, "td_create_checklist_item"], shared: "td_create_shared_checklist_item" }, { taskId, ...item });
      moved.movedChecklistItems++;
    }
    for (const file of children.files) {
      const uploaded = await callTool(
        evolu,
        target,
        { personal: [handleAttachmentTool, "td_upload_attachment"], shared: "td_upload_shared_attachment" },
        { taskId, filename: file.filename, mimeType: file.mimeType, content: file.base64 },
      );
      // Personal content lies in a shard of its own, and nothing sends that
      // shard again later. Shared content is part of the project's own data.
      if (uploaded.contentSynced === false) {
        throw new Error(`the content of "${file.filename}" did not reach the relay`);
      }
      moved.movedAttachments++;
    }
    // A zero-byte file has no content to carry and the upload refuses one.
    for (const _ of children.emptyFiles) losses.droppedEmptyAttachments++;

    for (const name of children.tags) {
      try {
        const tagId = tagIds.get(name) ?? (await tagInTarget(evolu, args, target, name, children.tagColors.get(name)!));
        tagIds.set(name, tagId);
        await callTool(evolu, target, { personal: [handleTagTool, "td_add_tag_to_task"], shared: "td_add_shared_tag_to_task" }, { taskId, tagId });
        moved.movedTags++;
      } catch {
        // The plan may not have tags, and only an admin may create one in a
        // shared project. Not worth refusing the move, worth naming it.
        losses.droppedTags.push(name);
      }
    }
  }

  for (const link of carriedLinks) {
    await callTool(evolu, target, { personal: [handleTaskLinkTool, "td_create_task_link"], shared: "td_create_shared_task_link" }, {
      sourceTaskId: idMap.get(link.sourceTaskId),
      targetTaskId: idMap.get(link.targetTaskId),
      linkType: link.linkType,
    });
    moved.movedLinks++;
  }
  return moved;
}

/**
 * The target's tag of that name, created when there is none.
 *
 * Štítky se párují jménem, stejně jako při sdílení v aplikaci: id se kopií
 * zahodilo a jméno je jediné, co obě strany sdílejí. A tag of the target
 * project wins, because the app offers a tag only in its own project.
 */
async function tagInTarget(evolu: EvoluInstance, args: MoveArgs, target: SideInfo, name: string, color: string): Promise<string> {
  const listed = await callTool(evolu, target, { personal: [handleTagTool, "td_list_tags"], shared: "td_list_shared_tags" }, {});
  const sameName = (listed.tags as any[]).filter((t) => (t.name as string) === name);
  const match = sameName.find((t) => t.projectId === args.targetProjectId) ?? sameName[0];
  if (match) return match.id as string;
  const created = await callTool(evolu, target, { personal: [handleTagTool, "td_create_tag"], shared: "td_create_shared_tag" }, {
    projectId: args.targetProjectId,
    name,
    color,
  });
  return created.tagId as string;
}

/** The task's own columns in a shape that is equal on both sides. */
function taskFields(row: any): Record<string, unknown> {
  return {
    name: row.name || null,
    description: (row.description as string | null)?.trim() || null,
    status: row.status ?? "todo",
    priority: row.priority ?? "medium",
    deadline: row.deadline || null,
    scheduledDate: row.scheduledDate || null,
    estimate: row.estimate || null,
    completedAt: row.completedAt || null,
    isOnProduction: row.isOnProduction === SQLITE_TRUE,
    isBlocked: row.isBlocked === SQLITE_TRUE,
    blockedReason: row.blockedReason || null,
    sprintNumber: row.sprintNumber || null,
    recurrenceType: row.recurrenceType || null,
    recurrenceInterval: row.recurrenceInterval || null,
    recurrenceEndDate: row.recurrenceEndDate || null,
    recurrenceDay: row.recurrenceDay ?? null,
    createdAt: effectiveCreatedAt(row),
  };
}

/**
 * Throws unless the source may go: everything it holds is in the target, the
 * relay has it, and the source has not changed since it was read.
 */
async function verifyCopy(
  evolu: EvoluInstance,
  source: SideInfo,
  target: SideInfo,
  idMap: Map<string, string>,
  content: Map<string, TaskChildren>,
  sourceTasks: Map<string, any>,
  carriedLinks: LinkRow[],
  losses: MoveLosses,
): Promise<void> {
  const problems: string[] = [];

  const targetTasks = new Map((await target.rows("task", TASK_COLUMNS)).map((t) => [t.id as string, t]));
  const copied = await readContent(evolu, target, [...idMap.values()]);
  for (const [oldId, newId] of idMap) {
    const code = sourceTasks.get(oldId).title as string;
    const row = targetTasks.get(newId);
    if (!row) {
      problems.push(`${code}: the task`);
      continue;
    }
    const expected = content.get(oldId)!;
    const missing = missingFromCopy(
      { fields: taskFields(sourceTasks.get(oldId)), ...expected, tags: expected.tags.filter((t) => !losses.droppedTags.includes(t)) },
      { fields: taskFields(row), ...copied.get(newId)! },
    );
    problems.push(...missing.map((what) => `${code}: ${what}`));
  }

  const linkKey = (from: unknown, to: unknown, type: unknown) => `${from} ${to} ${type}`;
  const targetLinks = new Set(
    (await target.rows("taskLink", ["sourceTaskId", "targetTaskId", "linkType"])).map((l) => linkKey(l.sourceTaskId, l.targetTaskId, l.linkType)),
  );
  for (const link of carriedLinks) {
    if (!targetLinks.has(linkKey(idMap.get(link.sourceTaskId), idMap.get(link.targetTaskId), link.linkType))) problems.push("a task link");
  }
  if (problems.length > 0) throw new Error(`the copy is not complete (${problems.join("; ")})`);

  if (!(await isInStep(target))) throw new Error("the relay has not confirmed the copy");

  // The copying takes seconds to minutes, and somebody may have logged time or
  // commented on the source meanwhile. That row exists only there.
  const now = new Map((await source.rows("task", TASK_COLUMNS)).map((t) => [t.id as string, t]));
  const subtreeNow = subtreeInOrder([...now.values()].map((t) => ({ id: t.id as string, parentTaskId: t.parentTaskId as string | null })), [...idMap.keys()][0]!);
  const latest = await readContent(evolu, source, [...idMap.keys()]);
  const changed =
    subtreeNow.length !== idMap.size ||
    subtreeNow.some((id) => {
      if (!idMap.has(id) || latest.get(id)!.unreadable.length > 0) return true;
      return missingFromCopy(
        { fields: taskFields(now.get(id)), ...latest.get(id)! },
        { fields: taskFields(sourceTasks.get(id)), ...content.get(id)! },
      ).length > 0;
    });
  if (changed) throw new Error("the source task changed while it was being copied, try again");
}
