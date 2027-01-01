import type { EvoluInstance } from '../evolu.js';
import { handleToolCall } from '../tools/index.js';

export interface SharedProject {
  sharedOwnerId: string;
  projectId: string | null;
  code: string | null;
  name: string | null;
}

/**
 * Shared projects, and the ids of personal ones that were shared. Tasks those
 * still have in the personal instance are leftovers the app does not show, so
 * neither does the CLI. (TODO-568)
 */
export async function sharedProjects(evolu: EvoluInstance): Promise<{ active: SharedProject[]; movedIds: Set<string> }> {
  const res = (await handleToolCall('td_list_shared_projects', { includeArchived: true }, evolu)) as {
    projects?: (SharedProject & { isArchived?: boolean })[];
  };
  const all = (res.projects ?? []).filter((p) => p.sharedOwnerId);
  return {
    active: all.filter((p) => !p.isArchived),
    movedIds: new Set(all.flatMap((p) => (p.projectId ? [p.projectId] : []))),
  };
}
