import type { EvoluInstance } from '../evolu.js';
import { handleToolCall } from '../tools/index.js';
import { sharedProjects } from './projects.js';

export interface FoundTask {
  id: string;
  code: string;
  name: string | null;
  status: string;
  priority: string | null;
  project: { id?: string; code?: string | null; name?: string | null } | null;
  /** Set when the task lives in a shared project; the tools need it. */
  sharedOwnerId?: string;
}

/** Tasks matching `query` in personal and shared projects, as the app sees them. */
export async function findTasks(query: string, evolu: EvoluInstance): Promise<FoundTask[]> {
  const res = (await handleToolCall('td_search_tasks', { query, limit: Number.MAX_SAFE_INTEGER }, evolu)) as {
    tasks?: FoundTask[];
  };
  const { movedIds } = await sharedProjects(evolu);
  return (res.tasks ?? []).filter((t) => t.sharedOwnerId || !t.project?.id || !movedIds.has(t.project.id));
}

/** The task with this code, or null. Two projects may use one code; then it throws. */
export async function resolveTask(code: string, evolu: EvoluInstance): Promise<FoundTask | null> {
  const wanted = code.trim().toLowerCase();
  const matches = (await findTasks(code.trim(), evolu)).filter((t) => t.code.toLowerCase() === wanted);
  if (matches.length > 1) {
    const where = matches.map((t) => `${t.project?.name ?? 'bez projektu'}${t.sharedOwnerId ? ' (sdílený)' : ''}`).join(', ');
    throw new Error(`kód ${code} má víc úkolů: ${where}. Uprav ho v aplikaci.`);
  }
  return matches[0] ?? null;
}

/** Tool name and arguments for the instance the task lives in. */
export function toolFor(task: FoundTask, personal: string, shared: string, args: Record<string, unknown>): [string, Record<string, unknown>] {
  return task.sharedOwnerId ? [shared, { sharedOwnerId: task.sharedOwnerId, ...args }] : [personal, args];
}
