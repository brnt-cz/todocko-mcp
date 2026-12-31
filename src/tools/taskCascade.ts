import { SQLITE_TRUE } from "../evolu.js";
import { nextTaskCode } from "./pure.js";

/**
 * What goes to the bin with a task and comes back with it, once and for both
 * instances. Mirrors the app's `db/taskCascade.ts` and `composables/useTrash.ts`.
 *
 * The app unified its cascades in TODO-516 and this server did not follow: a
 * shared task deleted here kept its worklogs, which the app went on adding to
 * every report, and a restored one came back without them. (TODO-563)
 *
 * Reading is shared, writing is not: each tool passes its own write, so the
 * shared one still names its owner where the guard over the source sees it.
 */

/** Tables that point at a task by `taskId`. */
export const TASK_CASCADE_TABLES = ["attachment", "worklog", "checklistItem", "taskComment", "taskTag"] as const;

/** Points at tasks by two columns, and a link goes with either end. */
export const TASK_CASCADE_LINK_TABLE = "taskLink";

/**
 * How far a child may sit from the deletion of its task and still count as
 * gone with it. Same number as the app's.
 */
export const CASCADE_WINDOW_MS = 10_000;

/** Same rule as the app: a child deleted on its own earlier stays deleted. */
export function wasDeletedWithTask(childUpdatedAt: unknown, taskDeletedAt: unknown): boolean {
  if (!childUpdatedAt || !taskDeletedAt) return true;
  const child = new Date(childUpdatedAt as string).getTime();
  const task = new Date(taskDeletedAt as string).getTime();
  if (!Number.isFinite(child) || !Number.isFinite(task)) return true;
  return Math.abs(child - task) <= CASCADE_WINDOW_MS;
}

/** Where the task lives. `ownerId` narrows the shared instance to one project. */
export interface TaskPlace {
  evolu: any;
  ownerId?: string;
}

export type WriteRow = (table: string, values: { id: string; isDeleted: 0 | 1 }) => void;

/** How many rows each table had. */
export type CascadeCounts = Record<string, number>;

async function rows(
  { evolu, ownerId }: TaskPlace,
  table: string,
  columns: string[],
  where: (query: any) => any,
): Promise<any[]> {
  const query = evolu.createQuery((db: any) => {
    const base = where(db.selectFrom(table).select(columns));
    return ownerId ? base.where("ownerId", "=", ownerId) : base;
  });
  return ((await evolu.loadQuery(query)) as any[]) ?? [];
}

async function childrenOf(place: TaskPlace, table: string, taskId: string, deleted: boolean): Promise<any[]> {
  const state = (query: any) => query.where("isDeleted", deleted ? "is" : "is not", SQLITE_TRUE);
  if (table === TASK_CASCADE_LINK_TABLE) {
    return rows(place, table, ["id", "updatedAt"], (q) =>
      state(q).where((eb: any) => eb.or([eb("sourceTaskId", "=", taskId), eb("targetTaskId", "=", taskId)])),
    );
  }
  const found = await rows(
    place,
    table,
    // `contentShard` exists in the personal instance only.
    table === "attachment" ? ["id", "updatedAt", "data", ...(place.ownerId ? [] : ["contentShard"])] : ["id", "updatedAt"],
    (q) => state(q).where("taskId", "=", taskId),
  );
  if (table !== "attachment" || !deleted) return found;
  // An attachment whose content is gone would come back as an empty row.
  // (app TODO-331, TODO-516)
  const withContent: any[] = [];
  for (const attachment of found) {
    const chunk = async () =>
      rows(place, "attachmentChunk", ["id"], (q) =>
        q.where("attachmentId", "=", attachment.id).where("isDeleted", "is not", SQLITE_TRUE).limit(1),
      );
    if (attachment.data || attachment.contentShard || (await chunk()).length > 0) withContent.push(attachment);
  }
  return withContent;
}

/**
 * Tombstone everything that belongs to a task. The task itself is left to the
 * caller. Attachment content stays, so a restore still has the files; the app
 * lets go of it when the bin expires.
 */
export async function deleteTaskRows(place: TaskPlace, taskId: string, write: WriteRow): Promise<CascadeCounts> {
  const counts: CascadeCounts = {};
  for (const table of [...TASK_CASCADE_TABLES, TASK_CASCADE_LINK_TABLE]) {
    const live = await childrenOf(place, table, taskId, false);
    for (const row of live) write(table, { id: row.id, isDeleted: 1 });
    counts[table] = live.length;
  }
  return counts;
}

/** The opposite: bring back what left together with the task. */
export async function restoreTaskRows(
  place: TaskPlace,
  taskId: string,
  taskDeletedAt: string | null,
  write: WriteRow,
): Promise<CascadeCounts> {
  const counts: CascadeCounts = {};
  for (const table of [...TASK_CASCADE_TABLES, TASK_CASCADE_LINK_TABLE]) {
    const gone = (await childrenOf(place, table, taskId, true)).filter((r) => wasDeletedWithTask(r.updatedAt, taskDeletedAt));
    // 0 and not null: `isDeleted` refuses null. (TODO-179)
    for (const row of gone) write(table, { id: row.id, isDeleted: 0 });
    counts[table] = gone.length;
  }
  return counts;
}

export interface TrashState {
  isDeleted: boolean;
  deletedAt: string | null;
  projectId: string | null;
}

/** Whether the task is in the bin now, read before anything changes it. */
export async function readTrashState(place: TaskPlace, taskId: string): Promise<TrashState> {
  const [row] = await rows(place, "task", ["isDeleted", "deletedAt", "projectId"], (q) => q.where("id", "=", taskId));
  return {
    isDeleted: row?.isDeleted === SQLITE_TRUE,
    deletedAt: (row?.deletedAt as string) ?? null,
    projectId: (row?.projectId as string) ?? null,
  };
}

/**
 * The code a restored task gets. The old one may belong to another task by
 * now, so the app always hands out a new one. `undefined` keeps the old code,
 * for a project that has none. Call it under the project's code lock.
 */
export async function codeForRestoredTask(place: TaskPlace, projectId: string | null): Promise<string | undefined> {
  if (!projectId) return undefined;
  const live = (q: any) => q.where("isDeleted", "is not", SQLITE_TRUE);
  const [project] = await rows(place, "project", ["code"], (q) => live(q).where("id", "=", projectId));
  if (!project?.code) return undefined;
  const tasks = await rows(place, "task", ["title"], (q) => live(q).where("projectId", "=", projectId));
  return nextTaskCode(project.code as string, tasks.map((t) => t.title as string));
}
