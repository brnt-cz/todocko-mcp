/**
 * Whether a task may move, and what the move costs. (TODO-525)
 *
 * Ported from the app's `src/db/taskMove.ts`, which is deliberately free of
 * Evolu so both sides can share the rules. MCP had no move at all:
 * `td_update_task` refused a `projectId` pointing at a shared project and
 * offered nothing instead, so an agent asked to move a task either failed or
 * recreated it and deleted the original, losing its worklogs, attachments,
 * comments and checklist on the way.
 *
 * Only the decision lives here. Carrying the rows across instances is the
 * other half and is not built yet; see the note on `moveRefusalMessage`.
 */

/** Permission levels, same strings as the app's `Permission`. */
export type Permission = "read" | "write" | "admin";

export function canWrite(permission: string | null | undefined): boolean {
  return permission === "write" || permission === "admin";
}

/** Where the task is now, or where it should go. */
export type TaskLocation =
  | { kind: "personal"; projectId: string | null }
  | { kind: "shared"; sharedOwnerId: string; projectId: string; isOwner: boolean; permission: string };

export type MoveRefusal =
  /** A task cannot be taken out of somebody else's shared project. */
  | "source-not-owned"
  /** No write access to the target. */
  | "target-read-only"
  /** Source and target are the same place. */
  | "same-project";

/** The one thing a move across instances cannot carry. */
export type MoveLoss = "mentions";

export interface MovePlan {
  crossesInstances: boolean;
  oneWay: boolean;
  losses: MoveLoss[];
}

export type MoveDecision = { ok: true; plan: MovePlan } | { ok: false; reason: MoveRefusal };

function sameProject(source: TaskLocation, target: TaskLocation): boolean {
  if (source.kind === "personal" && target.kind === "personal") {
    return source.projectId === target.projectId;
  }
  if (source.kind === "shared" && target.kind === "shared") {
    return source.sharedOwnerId === target.sharedOwnerId && source.projectId === target.projectId;
  }
  return false;
}

/**
 * The instance changes whenever the owner of the data changes.
 *
 * Two shared projects of different owners are two different stores, so that
 * is a move, not an update, even though both ends look shared.
 */
export function crossesInstances(source: TaskLocation, target: TaskLocation): boolean {
  if (source.kind !== target.kind) return true;
  if (source.kind === "shared" && target.kind === "shared") {
    return source.sharedOwnerId !== target.sharedOwnerId;
  }
  return false;
}

/**
 * May the move happen, and what to say about it beforehand.
 *
 * Taking a task *out of* a shared project is the owner's right alone. A
 * member with write access may create and change tasks, but pulling data out
 * of somebody else's project is a different thing from editing it.
 */
export function decideMove(source: TaskLocation, target: TaskLocation): MoveDecision {
  if (sameProject(source, target)) return { ok: false, reason: "same-project" };

  const crosses = crossesInstances(source, target);

  if (source.kind === "shared" && crosses && !source.isOwner) {
    return { ok: false, reason: "source-not-owned" };
  }

  if (target.kind === "shared" && !canWrite(target.permission)) {
    return { ok: false, reason: "target-read-only" };
  }

  return {
    ok: true,
    plan: {
      crossesInstances: crosses,
      oneWay: crosses && target.kind === "shared" && !target.isOwner,
      losses: crosses && target.kind === "shared" ? ["mentions"] : [],
    },
  };
}

/**
 * Who the task belongs to after the move. (app TODO-486)
 *
 * Within one instance nothing travels, so the assignee stays. Between two
 * shared projects identity has the same shape at both ends, an AppOwner id,
 * so it survives if that person is a member of the target too. Between the
 * personal and a shared instance the naming system changes, and the caller
 * supplies the translation.
 */
export function assigneeAfterMove(
  source: TaskLocation,
  target: TaskLocation,
  assigneeId: string | null | undefined,
  context: { translated?: string | null; targetMemberIds?: readonly string[] } = {},
): string | null {
  if (!assigneeId) return null;
  if (!crossesInstances(source, target)) return assigneeId;

  const sameNamespace = source.kind === "shared" && target.kind === "shared";
  const candidate = sameNamespace ? assigneeId : (context.translated ?? null);
  if (!candidate) return null;

  if (target.kind !== "shared") return candidate;

  return (context.targetMemberIds ?? []).includes(candidate) ? candidate : null;
}

/**
 * What to tell the caller instead of moving.
 *
 * A refusal says which rule it broke. The last case is not a rule but
 * missing work: carrying a task and its worklogs, attachments, comments and
 * checklist into another instance is the other half of TODO-525, and it
 * waits on TODO-516, because the delete cascades it would build on differ
 * between the two instances today.
 */
export function moveRefusalMessage(reason: MoveRefusal): string {
  switch (reason) {
    case "same-project":
      return "The task is already in that project.";
    case "source-not-owned":
      return "Only the owner of a shared project can move a task out of it.";
    case "target-read-only":
      return "You do not have write access to the target project.";
  }
}

/** The message for a move that is allowed but not implemented here yet. */
export const CROSS_INSTANCE_NOT_SUPPORTED =
  "Moving a task between a personal and a shared project, or between two shared projects, " +
  "is not supported by this server yet: it would have to carry the task's worklogs, " +
  "attachments, comments and checklist across, and dropping them silently is worse than " +
  "refusing. Do it in the app, which has supported it since TODO-483.";
