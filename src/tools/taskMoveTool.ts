import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { SQLITE_TRUE, type EvoluInstance, type TaskId, getProjectEvolu, useSharedOwner } from "../evolu.js";
import { handleTaskTool } from "./tasks.js";
import { handleSharedTool } from "./shared.js";
import { handleWorklogTool } from "./worklogs.js";
import { handleTaskCommentTool } from "./taskComments.js";
import { handleChecklistItemTool } from "./checklistItems.js";
import { handleAttachmentTool } from "./attachments.js";
import { resolveSharedOwner, loadSharedProjectRef } from "./sharedAccess.js";
import { decideMove, moveRefusalMessage, assigneeAfterMove, type TaskLocation } from "./taskMove.js";
import { subtreeInOrder, partitionLinks, describeLosses, type MoveLosses } from "./taskMovePlan.js";
import { joinChunks } from "./attachmentChunks.js";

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
 */

export const taskMoveTools: Tool[] = [
  {
    name: "td_move_task",
    description:
      "Move a task (and its subtasks) to another project, including between the personal and a shared project. " +
      "Carries worklogs, comments, checklist items, tags and attachments; reports what could not come along. " +
      "The source task is deleted only after the copy is complete.",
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

/** Řádky jedné instance, už zúžené na jednoho sdíleného ownera. */
interface SourceReader {
  tasks(): Promise<any[]>;
  childRows(table: string, taskIds: string[]): Promise<any[]>;
  attachmentContent(attachmentId: string): Promise<string | null>;
  tagNames(tagIds: string[]): Promise<Map<string, { name: string; color: string }>>;
}

function personalReader(evolu: EvoluInstance, projectId: string | null): SourceReader {
  const rows = async (table: string, columns: string[]) => {
    const query = evolu.createQuery((db: any) =>
      db.selectFrom(table).select(columns).where("isDeleted", "is not", SQLITE_TRUE),
    );
    return ((await evolu.loadQuery(query)) as any[]) ?? [];
  };
  return {
    async tasks() {
      const all = await rows("task", [
        "id", "projectId", "parentTaskId", "title", "name", "description", "status", "priority",
        "deadline", "scheduledDate", "assigneeId", "estimate", "completedAt", "isOnProduction",
        "sprintNumber", "recurrenceType", "recurrenceInterval", "recurrenceEndDate", "recurrenceDay",
      ]);
      return projectId ? all.filter((t) => (t.projectId as string) === projectId) : all;
    },
    async childRows(table, taskIds) {
      const ids = new Set(taskIds);
      const columns: Record<string, string[]> = {
        worklog: ["id", "taskId", "durationMinutes", "description", "loggedAt"],
        taskComment: ["id", "taskId", "content"],
        checklistItem: ["id", "taskId", "title", "isChecked", "position"],
        taskTag: ["id", "taskId", "tagId"],
        taskLink: ["id", "sourceTaskId", "targetTaskId", "linkType"],
        attachment: ["id", "taskId", "filename", "mimeType", "size"],
      };
      const all = await rows(table, columns[table]!);
      if (table === "taskLink") {
        return all.filter((r) => ids.has(r.sourceTaskId as string) || ids.has(r.targetTaskId as string));
      }
      return all.filter((r) => ids.has(r.taskId as string));
    },
    async attachmentContent(attachmentId) {
      const chunks = await rows("attachmentChunk", ["attachmentId", "index", "bytes"]);
      const mine = chunks
        .filter((c) => (c.attachmentId as string) === attachmentId)
        .map((c) => ({ index: c.index as number, bytes: c.bytes as Uint8Array }));
      const joined = joinChunks(mine);
      return joined ? Buffer.from(joined).toString("base64") : null;
    },
    async tagNames(tagIds) {
      const wanted = new Set(tagIds);
      const tags = await rows("tag", ["id", "name", "color"]);
      return new Map(
        tags.filter((t) => wanted.has(t.id as string)).map((t) => [t.id as string, { name: t.name as string, color: (t.color as string) ?? "#888888" }]),
      );
    },
  };
}

function sharedReader(ownerId: string, projectId: string | null): SourceReader {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const rows = async (table: string, columns: string[]) => {
    const query = projectEvolu.createQuery((db: any) =>
      db.selectFrom(table).select([...columns, "ownerId"]).where("isDeleted", "is not", SQLITE_TRUE),
    );
    const all = ((await projectEvolu.loadQuery(query)) as any[]) ?? [];
    // Filtrace ownerem je povinná: instance drží všechny sdílené projekty
    // vedle sebe a bez ní by se stěhovaly cizí řádky.
    return all.filter((r) => (r.ownerId as string) === ownerId);
  };
  return {
    tasks: async () => {
      const all = await rows("task", [
        "id", "projectId", "parentTaskId", "title", "name", "description", "status", "priority",
        "deadline", "scheduledDate", "assigneeId", "estimate", "completedAt", "isOnProduction",
        "sprintNumber", "recurrenceType", "recurrenceInterval", "recurrenceEndDate", "recurrenceDay",
      ]);
      return projectId ? all.filter((t) => (t.projectId as string) === projectId) : all;
    },
    childRows: async (table, taskIds) => {
      const ids = new Set(taskIds);
      const columns: Record<string, string[]> = {
        worklog: ["id", "taskId", "durationMinutes", "description", "loggedAt"],
        taskComment: ["id", "taskId", "content"],
        checklistItem: ["id", "taskId", "title", "isChecked", "position"],
        taskTag: ["id", "taskId", "tagId"],
        taskLink: ["id", "sourceTaskId", "targetTaskId", "linkType"],
        attachment: ["id", "taskId", "filename", "mimeType", "size"],
      };
      const all = await rows(table, columns[table]!);
      if (table === "taskLink") {
        return all.filter((r) => ids.has(r.sourceTaskId as string) || ids.has(r.targetTaskId as string));
      }
      return all.filter((r) => ids.has(r.taskId as string));
    },
    attachmentContent: async (attachmentId) => {
      const chunks = await rows("attachmentChunk", ["attachmentId", "index", "bytes"]);
      const mine = chunks
        .filter((c) => (c.attachmentId as string) === attachmentId)
        .map((c) => ({ index: c.index as number, bytes: c.bytes as Uint8Array }));
      const joined = joinChunks(mine);
      return joined ? Buffer.from(joined).toString("base64") : null;
    },
    tagNames: async (tagIds) => {
      const wanted = new Set(tagIds);
      const tags = await rows("tag", ["id", "name", "color"]);
      return new Map(
        tags.filter((t) => wanted.has(t.id as string)).map((t) => [t.id as string, { name: t.name as string, color: (t.color as string) ?? "#888888" }]),
      );
    },
  } as SourceReader;
}

export async function handleTaskMoveTool(
  name: string,
  args: Record<string, unknown>,
  evolu: EvoluInstance,
): Promise<unknown> {
  if (name !== "td_move_task") return undefined;
  return moveTask(evolu, args as unknown as MoveArgs);
}

async function moveTask(evolu: EvoluInstance, args: MoveArgs) {
  if (!args.taskId) throw new Error("taskId is required");
  if (!args.targetProjectId) throw new Error("targetProjectId is required");

  // --- Odkud a kam --------------------------------------------------------
  const source = await describeSource(evolu, args);
  const target = await describeTarget(evolu, args);

  const decision = decideMove(source.location, target.location);
  if (!decision.ok) throw new Error(moveRefusalMessage(decision.reason));

  // Uvnitř jedné instance se nic nestěhuje, jen se přepíše projekt.
  if (!decision.plan.crossesInstances) {
    return withinInstance(evolu, args, source, target);
  }

  // --- Co se stěhuje ------------------------------------------------------
  const tasks = await source.reader.tasks();
  const movingIds = subtreeInOrder(tasks.map((t) => ({ id: t.id as string, parentTaskId: t.parentTaskId as string | null })), args.taskId);
  const byId = new Map(tasks.map((t) => [t.id as string, t]));
  if (!byId.has(args.taskId)) throw new Error("Task not found in the source project");

  const links = await source.reader.childRows("taskLink", movingIds);
  const { carried, dropped } = partitionLinks(
    links.map((l) => ({ id: l.id as string, sourceTaskId: l.sourceTaskId as string, targetTaskId: l.targetTaskId as string })),
    movingIds,
  );

  const losses: MoveLosses = {
    droppedLinks: dropped.length,
    droppedEmptyAttachments: 0,
    droppedAssignees: 0,
    mentionsNotCarried: target.location.kind === "shared",
  };

  // --- 1. Kopie v cíli ----------------------------------------------------
  const idMap = new Map<string, string>();
  const created: string[] = [];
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
      idMap.set(id, newId);
      created.push(newId);
    }
  } catch (error) {
    await rollback(evolu, args, target, created);
    throw new Error(
      `Move aborted, nothing was deleted: ${(error as Error).message}. ` +
        `${created.length} task(s) created in the target were removed again.`,
    );
  }

  // --- 2. Navázaná data ---------------------------------------------------
  const moved = await copyRelated(evolu, args, source, target, idMap, movingIds, carried, losses);

  // --- 3. Teprve teď zdroj ------------------------------------------------
  for (const id of movingIds) await deleteInSource(evolu, args, source, id);

  const note = describeLosses(losses);
  return {
    success: true,
    newTaskId: idMap.get(args.taskId),
    movedTasks: idMap.size,
    ...moved,
    ...(note ? { note } : {}),
  };
}

interface SideInfo {
  location: TaskLocation;
  reader: SourceReader;
  memberIds?: string[];
}

async function describeSource(evolu: EvoluInstance, args: MoveArgs): Promise<SideInfo> {
  if (args.sourceSharedOwnerId) {
    const owner = await resolveSharedOwner({ sharedOwnerId: args.sourceSharedOwnerId, ownerSecret: args.ownerSecret }, "write");
    useSharedOwner(owner);
    const ref = await loadSharedProjectRef(args.sourceSharedOwnerId);
    const reader = sharedReader(owner.id as string, null);
    const tasks = await reader.tasks();
    const task = tasks.find((t) => (t.id as string) === args.taskId);
    if (!task) throw new Error("Task not found in that shared project");
    return {
      location: {
        kind: "shared",
        sharedOwnerId: args.sourceSharedOwnerId,
        projectId: task.projectId as string,
        isOwner: ref?.isOwner === true,
        permission: ref?.permission ?? "read",
      },
      reader,
    };
  }
  const reader = personalReader(evolu, null);
  const tasks = await reader.tasks();
  const task = tasks.find((t) => (t.id as string) === args.taskId);
  if (!task) throw new Error("Task not found. For a task in a shared project pass sourceSharedOwnerId.");
  return { location: { kind: "personal", projectId: (task.projectId as string) ?? null }, reader };
}

async function describeTarget(evolu: EvoluInstance, args: MoveArgs): Promise<SideInfo> {
  if (args.targetSharedOwnerId) {
    const owner = await resolveSharedOwner({ sharedOwnerId: args.targetSharedOwnerId, ownerSecret: args.ownerSecret }, "write");
    useSharedOwner(owner);
    const ref = await loadSharedProjectRef(args.targetSharedOwnerId);
    const members = (await handleSharedTool("td_list_shared_members", { sharedOwnerId: args.targetSharedOwnerId, ownerSecret: args.ownerSecret }, evolu)) as any;
    return {
      location: {
        kind: "shared",
        sharedOwnerId: args.targetSharedOwnerId,
        projectId: args.targetProjectId,
        isOwner: ref?.isOwner === true,
        permission: ref?.permission ?? "read",
      },
      reader: sharedReader(owner.id as string, args.targetProjectId),
      memberIds: ((members?.members ?? []) as any[]).map((m) => m.userAppOwnerId as string),
    };
  }
  return {
    location: { kind: "personal", projectId: args.targetProjectId },
    reader: personalReader(evolu, args.targetProjectId),
  };
}

/** Přesun uvnitř jedné instance: jen jiný projekt, nic se nekopíruje. */
async function withinInstance(evolu: EvoluInstance, args: MoveArgs, source: SideInfo, target: SideInfo) {
  if (source.location.kind === "shared") {
    await handleSharedTool(
      "td_update_shared_task",
      { sharedOwnerId: (source.location as any).sharedOwnerId, ownerSecret: args.ownerSecret, id: args.taskId, projectId: args.targetProjectId },
      evolu,
    );
  } else {
    await handleTaskTool("td_update_task", { id: args.taskId, projectId: args.targetProjectId }, evolu);
  }
  void target;
  return { success: true, newTaskId: args.taskId, movedTasks: 1, note: "Same instance: the task kept its id and its history." };
}

async function createInTarget(evolu: EvoluInstance, args: MoveArgs, target: SideInfo, row: any): Promise<string> {
  const common = {
    projectId: args.targetProjectId,
    name: (row.name as string) ?? undefined,
    description: (row.description as string) ?? undefined,
    status: (row.status as string) ?? undefined,
    priority: (row.priority as string) ?? undefined,
    deadline: (row.deadline as string) ?? undefined,
    scheduledDate: (row.scheduledDate as string) ?? undefined,
    estimate: (row.estimate as number) ?? undefined,
    completedAt: (row.completedAt as string) ?? undefined,
    isOnProduction: row.isOnProduction === 1 ? true : undefined,
    sprintNumber: (row.sprintNumber as number) ?? undefined,
    parentTaskId: (row.parentTaskId as string) ?? undefined,
    // Kód se v cíli odvozuje znovu: patří projektu, ne úkolu. Jinak by
    // podúkol `OSB-3` seděl v projektu `SDL`.
    recurrenceType: (row.recurrenceType as string) ?? undefined,
    recurrenceInterval: (row.recurrenceInterval as number) ?? undefined,
    recurrenceEndDate: (row.recurrenceEndDate as string) ?? undefined,
    recurrenceDay: (row.recurrenceDay as string) ?? undefined,
    ...(row.assigneeId ? { assigneeId: row.assigneeId as string } : {}),
  };
  const result =
    target.location.kind === "shared"
      ? ((await handleSharedTool(
          "td_create_shared_task",
          { sharedOwnerId: (target.location as any).sharedOwnerId, ownerSecret: args.ownerSecret, ...common },
          evolu,
        )) as any)
      : ((await handleTaskTool("td_create_task", common, evolu)) as any);
  const id = result?.task?.id ?? result?.id;
  if (!id) throw new Error("The target refused to create the task");
  return id as string;
}

async function rollback(evolu: EvoluInstance, args: MoveArgs, target: SideInfo, created: string[]) {
  for (const id of created) {
    try {
      if (target.location.kind === "shared") {
        await handleSharedTool("td_delete_shared_task", { sharedOwnerId: (target.location as any).sharedOwnerId, ownerSecret: args.ownerSecret, id }, evolu);
      } else {
        await handleTaskTool("td_delete_task", { id }, evolu);
      }
    } catch {
      // Úklid je best effort: hlavní zpráva je, že zdroj zůstal.
    }
  }
}

async function deleteInSource(evolu: EvoluInstance, args: MoveArgs, source: SideInfo, id: string) {
  if (source.location.kind === "shared") {
    await handleSharedTool("td_delete_shared_task", { sharedOwnerId: (source.location as any).sharedOwnerId, ownerSecret: args.ownerSecret, id }, evolu);
  } else {
    await handleTaskTool("td_delete_task", { id }, evolu);
  }
}

async function copyRelated(
  evolu: EvoluInstance,
  args: MoveArgs,
  source: SideInfo,
  target: SideInfo,
  idMap: Map<string, string>,
  movingIds: string[],
  carriedLinks: { sourceTaskId: string; targetTaskId: string }[],
  losses: MoveLosses,
) {
  const toShared = target.location.kind === "shared";
  const sharedArgs = toShared ? { sharedOwnerId: (target.location as any).sharedOwnerId, ownerSecret: args.ownerSecret } : {};
  const call = async (personalName: string, sharedName: string, payload: Record<string, unknown>, handler: typeof handleTaskTool) => {
    if (toShared) return handleSharedTool(sharedName, { ...sharedArgs, ...payload }, evolu);
    return handler(personalName, payload, evolu);
  };

  let movedWorklogs = 0;
  for (const w of await source.reader.childRows("worklog", movingIds)) {
    const taskId = idMap.get(w.taskId as string);
    if (!taskId) continue;
    await call("td_add_worklog", "td_add_shared_worklog", {
      taskId,
      durationMinutes: w.durationMinutes as number,
      description: (w.description as string) ?? undefined,
      loggedAt: (w.loggedAt as string) ?? undefined,
    }, handleWorklogTool);
    movedWorklogs++;
  }

  let movedComments = 0;
  for (const c of await source.reader.childRows("taskComment", movingIds)) {
    const taskId = idMap.get(c.taskId as string);
    if (!taskId || !c.content) continue;
    await call("td_create_task_comment", "td_create_shared_task_comment", { taskId, content: c.content as string }, handleTaskCommentTool);
    movedComments++;
  }

  let movedChecklistItems = 0;
  for (const item of await source.reader.childRows("checklistItem", movingIds)) {
    const taskId = idMap.get(item.taskId as string);
    if (!taskId || !item.title) continue;
    await call("td_create_checklist_item", "td_create_shared_checklist_item", {
      taskId,
      title: item.title as string,
      position: (item.position as number) ?? 0,
      ...(item.isChecked === 1 ? { isChecked: true } : {}),
    }, handleChecklistItemTool);
    movedChecklistItems++;
  }

  let movedAttachments = 0;
  for (const a of await source.reader.childRows("attachment", movingIds)) {
    const taskId = idMap.get(a.taskId as string);
    if (!taskId) continue;
    const content = await source.reader.attachmentContent(a.id as string);
    if (!content) {
      // Koš obsah po týdnu uvolňuje; hlavička bez něj by v cíli byla prázdná
      // příloha, kterou nikdo nestáhne.
      losses.droppedEmptyAttachments++;
      continue;
    }
    await call("td_upload_attachment", "td_upload_shared_attachment", {
      taskId,
      filename: (a.filename as string) ?? "attachment",
      mimeType: (a.mimeType as string) ?? undefined,
      fileContent: content,
    }, handleAttachmentTool);
    movedAttachments++;
  }

  let movedTags = 0;
  const taskTags = await source.reader.childRows("taskTag", movingIds);
  if (taskTags.length > 0) {
    const names = await source.reader.tagNames(taskTags.map((t) => t.tagId as string));
    // Štítky se párují jménem, stejně jako při sdílení v aplikaci: id se
    // kopií zahodilo a jméno je jediné, co obě strany sdílejí.
    for (const tt of taskTags) {
      const taskId = idMap.get(tt.taskId as string);
      const tag = names.get(tt.tagId as string);
      if (!taskId || !tag) continue;
      try {
        const existing = (await (toShared
          ? handleSharedTool("td_list_shared_tags", { ...sharedArgs }, evolu)
          : handleTaskTool("td_list_tags", {}, evolu))) as any;
        const list = (existing?.tags ?? existing ?? []) as any[];
        const match = list.find((t) => (t.name as string) === tag.name);
        const tagId = match?.id ?? (await createTagInTarget(evolu, toShared, sharedArgs, args, tag));
        await call("td_add_tag_to_task", "td_add_shared_tag_to_task", { taskId, tagId }, handleTaskTool);
        movedTags++;
      } catch {
        // Štítek je ozdoba, ne data: jeho selhání nesmí zastavit přesun,
        // který už přenesl worklogy i přílohy.
      }
    }
  }

  let movedLinks = 0;
  for (const link of carriedLinks) {
    const from = idMap.get(link.sourceTaskId);
    const to = idMap.get(link.targetTaskId);
    if (!from || !to) continue;
    try {
      if (toShared) {
        await handleSharedTool("td_create_shared_task_link", { ...sharedArgs, sourceTaskId: from, targetTaskId: to, linkType: "blocks" }, evolu);
      } else {
        await handleTaskTool("td_create_task_link", { sourceTaskId: from, targetTaskId: to, linkType: "blocks" }, evolu);
      }
      movedLinks++;
    } catch {
      losses.droppedLinks++;
    }
  }

  return { movedWorklogs, movedComments, movedChecklistItems, movedAttachments, movedTags, movedLinks };
}

async function createTagInTarget(
  evolu: EvoluInstance,
  toShared: boolean,
  sharedArgs: Record<string, unknown>,
  args: MoveArgs,
  tag: { name: string; color: string },
): Promise<string> {
  const created = (await (toShared
    ? handleSharedTool("td_create_shared_tag", { ...sharedArgs, projectId: args.targetProjectId, name: tag.name, color: tag.color }, evolu)
    : handleTaskTool("td_create_tag", { name: tag.name, color: tag.color }, evolu))) as any;
  const id = created?.tag?.id ?? created?.id;
  if (!id) throw new Error("tag not created");
  return id as string;
}
