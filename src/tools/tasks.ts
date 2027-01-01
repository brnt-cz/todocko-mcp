import { assertTierFeature } from "./tierWarning.js";
import { codeForRestoredTask, deleteTaskRows, planDeletion, readTrashState, restoreTaskRows, SUBTASKS_PROPERTY, type SubtaskChoice, type WriteRow } from "./taskCascade.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { NonEmptyTrimmedString100, NonEmptyTrimmedString1000, Int } from "@evolu/common";
import { SQLITE_TRUE, type TaskId, type TagId, type ProjectId, type UserId, type DeploymentStageId, type EvoluInstance, getSyncHealth, getAppOwnerId } from "../evolu.js";
import { onMarkedDone, applyDoneOutcome } from "../utils/recurrenceTransition.js";
import { createMutationWaiter, assertMutation, waitForSync, safeLoadQuery, withTaskCodeLock, nextTaskCode, assertTaskCodeForProject, assertMaxLength, RichTextString, MAX_RICH_TEXT_LENGTH, topPositionForNewTask, defaultTagIdsForProject, assertRowExists, assertNotSharedProject } from "./helpers.js";
import { effectiveCreatedAt, recurrenceDayValue, resolveCompletedAt, type CopiedTask, type MoveWithinInstance, assertValidParent } from "./pure.js";
import { freeTierNote } from "./tierWarning.js";
import { logTaskCreate, logTaskDelete, logTaskUpdate, TRACKED_TASK_FIELDS } from "../utils/activityLog.js";
import { assertCopyCanNumberTasks } from "../utils/syncFreshness.js";
import { withAllSharedOwners, loadSharedProjectRefs } from "./shared.js";

export const taskTools: Tool[] = [
  {
    name: "td_list_tasks",
    description: "List tasks with optional filters. Returns task id, title (code), name, status, priority, deadline, scheduledDate, and project info.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Filter by project ID",
        },
        projectCode: {
          type: "string",
          description: "Filter by project code (e.g., 'TODO')",
        },
        status: {
          type: "string",
          enum: ["backlog", "todo", "in_progress", "review", "done", "recurring"],
          description: "Filter by status",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Filter by priority",
        },
        assigneeId: {
          type: "string",
          description: "Filter by assignee user ID",
        },
        limit: {
          type: "number",
          description: "Maximum number of tasks to return (default: 50)",
        },
      },
    },
  },
  {
    name: "td_get_task",
    description: "Get a specific task by ID or code (e.g., 'PROJ-123'). Includes the recurrence settings (type, interval, day, end date) when the task recurs.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Task ID",
        },
        code: {
          type: "string",
          description: "Task code (e.g., 'PROJ-123')",
        },
      },
    },
  },
  {
    name: "td_create_task",
    description: "Create a new task in Todocko",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Project ID (required)",
        },
        name: {
          type: "string",
          description: "Human-readable task name/summary",
        },
        description: {
          type: "string",
          description: "Task description (HTML supported)",
        },
        status: {
          type: "string",
          enum: ["backlog", "todo", "in_progress", "review", "done", "recurring"],
          description: "Task status (default: 'todo')",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Task priority (default: 'medium')",
        },
        deadline: {
          type: "string",
          description: "Deadline in ISO format (e.g., '2024-12-31')",
        },
        scheduledDate: {
          type: "string",
          description: "Scheduled date for when to work on the task (YYYY-MM-DD)",
        },
        assigneeId: {
          type: "string",
          description: "User ID to assign the task to",
        },
        estimate: {
          type: "number",
          description: "Time estimate in minutes",
        },
        recurrenceType: {
          type: "string",
          enum: ["none", "daily", "weekly", "monthly", "yearly", "custom"],
          description: "Recurrence type (default: 'none')",
        },
        recurrenceInterval: {
          type: "number",
          description: "Recurrence interval (e.g., every 2 weeks)",
        },
        recurrenceEndDate: {
          type: "string",
          description: "Recurrence end date (ISO format)",
        },
        recurrenceDay: {
          type: "string",
          description: "Recurrence day: for weekly=1-7 (Mon-Sun ISO), for monthly=1-31 (day of month) or 0 (last day), or null to clear",
        },
        sprintNumber: {
          type: "number",
          description: "Sprint number for the task",
        },
        parentTaskId: {
          type: "string",
          description: "Parent task ID to create this as a sub-task",
        },
        code: {
          type: "string",
          description: "Override auto-generated task code (e.g., 'TODO-134'). Use only to restore deleted tasks.",
        },
        isBlocked: {
          type: "boolean",
          description: "Set blocked status",
        },
        blockedReason: {
          type: "string",
          description: "Reason for being blocked",
        },
        completedAt: {
          type: "string",
          description: "ISO timestamp for when the task was completed (only meaningful when status='done').",
        },
        isOnProduction: {
          type: "boolean",
          description: "Set production badge.",
        },
      },
      required: ["projectId"],
    },
  },
  {
    name: "td_update_task",
    description: "Update an existing task",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Task ID (required)",
        },
        name: {
          type: "string",
          description: "Human-readable task name/summary",
        },
        description: {
          type: "string",
          description: "Task description",
        },
        status: {
          type: "string",
          enum: ["backlog", "todo", "in_progress", "review", "done", "recurring"],
          description: "Task status",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Task priority",
        },
        deadline: {
          type: "string",
          description: "Deadline in ISO format, or null to clear",
        },
        scheduledDate: {
          type: "string",
          description: "Scheduled date for when to work on the task (YYYY-MM-DD), or null to clear",
        },
        assigneeId: {
          type: "string",
          description: "User ID to assign, or null to unassign",
        },
        isBlocked: {
          type: "boolean",
          description: "Set blocked status",
        },
        blockedReason: {
          type: "string",
          description: "Reason for being blocked",
        },
        estimate: {
          type: "number",
          description: "Time estimate in minutes",
        },
        isOnProduction: {
          type: "boolean",
          description: "Set production badge (simple flag when no custom deployment stages)",
        },
        deploymentStageId: {
          type: "string",
          description: "Deployment stage ID, or null to clear",
        },
        recurrenceType: {
          type: "string",
          enum: ["none", "daily", "weekly", "monthly", "yearly", "custom"],
          description: "Recurrence type",
        },
        recurrenceInterval: {
          type: "number",
          description: "Recurrence interval",
        },
        recurrenceEndDate: {
          type: "string",
          description: "Recurrence end date (ISO format), or null to clear",
        },
        recurrenceDay: {
          type: "string",
          description: "Recurrence day: for weekly=1-7 (Mon-Sun ISO), for monthly=1-31 (day of month) or 0 (last day), or null to clear",
        },
        sprintNumber: {
          type: "number",
          description: "Sprint number for the task, or null to clear",
        },
        parentTaskId: {
          type: "string",
          description: "Parent task ID, or null to detach from parent",
        },
        completedAt: {
          type: "string",
          description:
            "Completion timestamp, or null to clear it. Normally left out: it follows the status by itself. " +
            "Pass it when backfilling an import, where the real completion time is known.",
        },
        isDeleted: {
          type: "boolean",
          description: "Soft-delete flag. True moves the task to the bin with everything that belongs to it, false restores it and them; a restored task gets a new code.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "td_search_tasks",
    description: "Search tasks by code, name, or description. Covers shared projects as well as personal ones.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query (required)",
        },
        limit: {
          type: "number",
          description: "Maximum results (default: 20)",
        },
        includeShared: {
          type: "boolean",
          description: "Search joined shared projects too (default: true). Set false to skip them and answer faster.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "td_bulk_update_tasks",
    description: "Bulk update multiple tasks at once. Updates status, priority, assignee, or deployment stage for multiple task IDs.",
    inputSchema: {
      type: "object",
      properties: {
        taskIds: {
          type: "array",
          items: { type: "string" },
          description: "Array of task IDs to update (required)",
        },
        status: {
          type: "string",
          enum: ["backlog", "todo", "in_progress", "review", "done", "recurring"],
          description: "New status for all tasks",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "New priority for all tasks",
        },
        assigneeId: {
          type: "string",
          description: "User ID to assign, or null to unassign",
        },
        deploymentStageId: {
          type: "string",
          description: "Deployment stage ID, or null to clear",
        },
        sprintNumber: {
          type: "number",
          description: "Sprint number for the tasks, or null to clear",
        },
      },
      required: ["taskIds"],
    },
  },
  {
    name: "td_bulk_delete_tasks",
    description: "Bulk delete multiple tasks at once. Marks tasks as deleted (soft delete).",
    inputSchema: {
      type: "object",
      properties: {
        taskIds: {
          type: "array",
          items: { type: "string" },
          description: "Array of task IDs to delete (required)",
        },
        subtasks: SUBTASKS_PROPERTY,
      },
      required: ["taskIds"],
    },
  },
  {
    name: "td_delete_task",
    description: "Soft-delete a single personal task (cascades to its worklogs and attachments). For shared-project tasks use td_delete_shared_task.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task ID (required)" },
        subtasks: SUBTASKS_PROPERTY,
      },
      required: ["id"],
    },
  },
];

export async function handleTaskTool(
  name: string,
  args: Record<string, unknown>,
  evolu: EvoluInstance
): Promise<unknown> {
  switch (name) {
    case "td_list_tasks":
      return listTasks(evolu, args as {
        projectId?: string;
        projectCode?: string;
        status?: string;
        priority?: string;
        assigneeId?: string;
        limit?: number;
      });
    case "td_get_task":
      return getTask(evolu, args as { id?: string; code?: string });
    case "td_create_task":
      return createTask(evolu, args as {
        projectId: string;
        name?: string;
        description?: string;
        status?: string;
        priority?: string;
        deadline?: string;
        scheduledDate?: string;
        assigneeId?: string;
        estimate?: number;
        recurrenceType?: string;
        recurrenceInterval?: number;
        recurrenceEndDate?: string;
        recurrenceDay?: string;
        sprintNumber?: number;
        parentTaskId?: string;
        code?: string;
        completedAt?: string;
        isOnProduction?: boolean;
      });
    case "td_update_task":
      return updateTask(evolu, args as {
        id: string;
        name?: string;
        description?: string;
        status?: string;
        priority?: string;
        deadline?: string | null;
        scheduledDate?: string | null;
        assigneeId?: string | null;
        isBlocked?: boolean;
        blockedReason?: string;
        estimate?: number;
        isOnProduction?: boolean;
        deploymentStageId?: string | null;
        recurrenceType?: string;
        recurrenceInterval?: number;
        recurrenceEndDate?: string | null;
        recurrenceDay?: string | null;
        sprintNumber?: number | null;
        parentTaskId?: string | null;
        isDeleted?: boolean;
      });
    case "td_search_tasks":
      return searchTasks(evolu, args as { query: string; limit?: number; includeShared?: boolean });
    case "td_bulk_update_tasks":
      return bulkUpdateTasks(evolu, args as {
        taskIds: string[];
        status?: string;
        priority?: string;
        assigneeId?: string | null;
        deploymentStageId?: string | null;
        sprintNumber?: number | null;
      });
    case "td_bulk_delete_tasks":
      return bulkDeleteTasks(evolu, args as { taskIds: string[]; subtasks?: SubtaskChoice });
    case "td_delete_task":
      return deleteTask(evolu, args as { id: string; subtasks?: SubtaskChoice });
    default:
      return undefined;
  }
}

// Helper functions to load related data without LEFT JOINs
// Evolu's loadQuery hangs indefinitely with LEFT JOIN queries in Node.js

async function loadProjectsMap(evolu: EvoluInstance, ids: Set<string>): Promise<Map<string, any>> {
  if (ids.size === 0) return new Map();
  const query = evolu.createQuery((db: any) =>
    db.selectFrom("project").select(["id", "name", "code", "color"]).where("isDeleted", "is not", SQLITE_TRUE)
  );
  const rows = await safeLoadQuery(evolu,query);
  const map = new Map<string, any>();
  for (const r of rows as any[]) {
    if (ids.has(r.id)) map.set(r.id, r);
  }
  return map;
}

async function loadUsersMap(evolu: EvoluInstance, ids: Set<string>): Promise<Map<string, any>> {
  if (ids.size === 0) return new Map();
  const query = evolu.createQuery((db: any) =>
    db.selectFrom("user").select(["id", "name"]).where("isDeleted", "is not", SQLITE_TRUE)
  );
  const rows = await safeLoadQuery(evolu,query);
  const map = new Map<string, any>();
  for (const r of rows as any[]) {
    if (ids.has(r.id)) map.set(r.id, r);
  }
  return map;
}

async function loadDeploymentStagesMap(evolu: EvoluInstance, ids: Set<string>): Promise<Map<string, any>> {
  if (ids.size === 0) return new Map();
  const query = evolu.createQuery((db: any) =>
    db.selectFrom("deploymentStage").select(["id", "name", "color"]).where("isDeleted", "is not", SQLITE_TRUE)
  );
  const rows = await safeLoadQuery(evolu,query);
  const map = new Map<string, any>();
  for (const r of rows as any[]) {
    if (ids.has(r.id)) map.set(r.id, r);
  }
  return map;
}

async function listTasks(
  evolu: EvoluInstance,
  args: {
    projectId?: string;
    projectCode?: string;
    status?: string;
    priority?: string;
    assigneeId?: string;
    limit?: number;
  }
) {
  // If filtering by project code, first get the project ID
  let projectIdToFilter = args.projectId as ProjectId | undefined;
  if (args.projectCode && !projectIdToFilter) {
    const projectQuery = evolu.createQuery((db: any) =>
      db
        .selectFrom("project")
        .select(["id"])
        .where("code", "=", args.projectCode as unknown as typeof NonEmptyTrimmedString100.Output)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .limit(1)
    );
    const projectResult = await safeLoadQuery(evolu,projectQuery);
    if (projectResult.length > 0) {
      projectIdToFilter = (projectResult[0] as any).id;
    }
  }

  // Query tasks without LEFT JOINs (Evolu loadQuery hangs with joins)
  const query = evolu.createQuery((db: any) => {
    let q = db
      .selectFrom("task")
      .select([
        "id",
        "title",
        "name",
        "status",
        "priority",
        "deadline",
        "scheduledDate",
        "isBlocked",
        "estimate",
        "completedAt",
        "position",
        "isOnProduction",
        "deploymentStageId",
        "sprintNumber",
        "parentTaskId",
        "projectId",
        "assigneeId",
      ])
      .where("isDeleted", "is not", SQLITE_TRUE);

    if (projectIdToFilter) {
      q = q.where("projectId", "=", projectIdToFilter);
    }
    if (args.status) {
      q = q.where("status", "=", args.status);
    }
    if (args.priority) {
      q = q.where("priority", "=", args.priority);
    }
    if (args.assigneeId) {
      q = q.where("assigneeId", "=", args.assigneeId as UserId);
    }

    return q.orderBy("position", "asc").limit(args.limit || 50);
  });

  const result = await safeLoadQuery(evolu,query);

  // Collect unique IDs for enrichment
  const projectIds = new Set<string>();
  const userIds = new Set<string>();
  const stageIds = new Set<string>();
  for (const t of result as any[]) {
    if (t.projectId) projectIds.add(t.projectId);
    if (t.assigneeId) userIds.add(t.assigneeId);
    if (t.deploymentStageId) stageIds.add(t.deploymentStageId);
  }

  // Load related data in parallel (separate queries, no joins)
  const [projectsMap, usersMap, stagesMap] = await Promise.all([
    loadProjectsMap(evolu, projectIds),
    loadUsersMap(evolu, userIds),
    loadDeploymentStagesMap(evolu, stageIds),
  ]);

  return {
    count: result.length,
    tasks: result.map((t: any) => {
      const project = projectsMap.get(t.projectId);
      const assignee = usersMap.get(t.assigneeId);
      const stage = stagesMap.get(t.deploymentStageId);
      return {
        id: t.id,
        code: t.title,
        name: t.name,
        status: t.status,
        priority: t.priority,
        deadline: t.deadline,
        scheduledDate: t.scheduledDate,
        isBlocked: t.isBlocked === SQLITE_TRUE,
        estimate: t.estimate,
        completedAt: t.completedAt,
        isOnProduction: t.isOnProduction === SQLITE_TRUE,
        sprintNumber: t.sprintNumber ?? null,
        parentTaskId: t.parentTaskId ?? null,
        deploymentStage: stage
          ? { id: t.deploymentStageId, name: stage.name, color: stage.color }
          : null,
        project: project
          ? { id: t.projectId, name: project.name, code: project.code, color: project.color }
          : null,
        assignee: assignee
          ? { id: t.assigneeId, name: assignee.name }
          : null,
      };
    }),
  };
}

async function getTask(
  evolu: EvoluInstance,
  args: { id?: string; code?: string }
) {
  if (!args.id && !args.code) {
    throw new Error("Either id or code is required");
  }

  // Query task without LEFT JOINs (Evolu loadQuery hangs with joins)
  const query = evolu.createQuery((db: any) => {
    let q = db
      .selectFrom("task")
      .select([
        "id",
        "title",
        "name",
        "description",
        "status",
        "priority",
        "deadline",
        "scheduledDate",
        "isBlocked",
        "blockedReason",
        "estimate",
        "completedAt",
        "position",
        "createdAt",
        // Datum vzniku ze zálohy; bez něj by obnovený úkol tvrdil, že vznikl
        // v den obnovy, a MCP by se s appkou rozcházelo o celou historii.
        // (app TODO-422, TODO-112)
        "originalCreatedAt",
        "isOnProduction",
        "deploymentStageId",
        "sprintNumber",
        "parentTaskId",
        "projectId",
        "assigneeId",
        // Recurrence used to be readable only through td_list_recurring_tasks,
        // which returned nothing at all — so a task's schedule could be written
        // but never checked. (TODO-242)
        "recurrenceType",
        "recurrenceInterval",
        "recurrenceDay",
        "recurrenceEndDate",
      ])
      .where("isDeleted", "is not", SQLITE_TRUE);

    if (args.id) {
      q = q.where("id", "=", args.id as TaskId);
    } else if (args.code) {
      q = q.where("title", "=", args.code as unknown as typeof NonEmptyTrimmedString100.Output);
    }

    return q.limit(1);
  });

  const result = await safeLoadQuery(evolu,query);
  if (result.length === 0) {
    return { error: "Task not found" };
  }

  const t = result[0] as any;

  // Load related data and worklogs in parallel (no joins)
  const [projectsMap, usersMap, stagesMap, worklogs] = await Promise.all([
    t.projectId ? loadProjectsMap(evolu, new Set([t.projectId])) : Promise.resolve(new Map()),
    t.assigneeId ? loadUsersMap(evolu, new Set([t.assigneeId])) : Promise.resolve(new Map()),
    t.deploymentStageId ? loadDeploymentStagesMap(evolu, new Set([t.deploymentStageId])) : Promise.resolve(new Map()),
    evolu.loadQuery(evolu.createQuery((db: any) =>
      db
        .selectFrom("worklog")
        .select(["durationMinutes"])
        .where("taskId", "=", t.id)
        .where("isDeleted", "is not", SQLITE_TRUE)
    )),
  ]);

  const totalLoggedMinutes = worklogs.reduce((sum: number, w: any) => sum + (w.durationMinutes || 0), 0);
  const project = projectsMap.get(t.projectId);
  const assignee = usersMap.get(t.assigneeId);
  const stage = stagesMap.get(t.deploymentStageId);

  return {
    id: t.id,
    code: t.title,
    name: t.name,
    description: t.description,
    status: t.status,
    priority: t.priority,
    deadline: t.deadline,
    scheduledDate: t.scheduledDate,
    isBlocked: t.isBlocked === SQLITE_TRUE,
    blockedReason: t.blockedReason,
    estimate: t.estimate,
    totalLoggedMinutes,
    completedAt: t.completedAt,
    createdAt: effectiveCreatedAt(t),
    isOnProduction: t.isOnProduction === SQLITE_TRUE,
    sprintNumber: t.sprintNumber ?? null,
    parentTaskId: t.parentTaskId ?? null,
    recurrence: t.recurrenceType
      ? {
          type: t.recurrenceType,
          // Only editable in the app for `custom`, where it means days, but it is
          // applied to every type — as months for monthly, weeks for weekly. A
          // leftover value is how a task ends up recurring every 15 months
          // (TODO-241), which is exactly why it needs to be readable.
          interval: t.recurrenceInterval ?? 1,
          day: t.recurrenceDay ?? null,
          endDate: t.recurrenceEndDate ?? null,
        }
      : null,
    deploymentStage: stage
      ? { id: t.deploymentStageId, name: stage.name, color: stage.color }
      : null,
    project: project
      ? { id: t.projectId, name: project.name, code: project.code, color: project.color }
      : null,
    assignee: assignee
      ? { id: t.assigneeId, name: assignee.name }
      : null,
  };
}

async function createTask(
  evolu: EvoluInstance,
  args: {
    projectId: string;
    name?: string;
    description?: string;
    status?: string;
    priority?: string;
    deadline?: string;
    scheduledDate?: string;
    assigneeId?: string;
    estimate?: number;
    recurrenceType?: string;
    recurrenceInterval?: number;
    recurrenceEndDate?: string;
    recurrenceDay?: string;
    sprintNumber?: number;
    parentTaskId?: string;
    code?: string;
    completedAt?: string;
    isOnProduction?: boolean;
    isBlocked?: boolean;
    blockedReason?: string;
    copyOf?: CopiedTask;
  }
) {
  // Validate field lengths up-front for clear errors (Evolu caps these).
  assertMaxLength(args.name, 100, "name");
  assertMaxLength(args.description, MAX_RICH_TEXT_LENGTH, "description");
  assertMaxLength(args.blockedReason, 1000, "blockedReason");
  // Opakování je placená funkce; úkol bez ní vznikne, jen se nebude opakovat,
  // a agent se to musí dozvědět teď, ne až uživatel čeká na další kolo.
  // (TODO-524)
  if (args.assigneeId && !args.copyOf) await assertRowExists(evolu, "user", args.assigneeId, "Assignee", undefined, true);
  if (args.parentTaskId) await assertValidParent(evolu, args.parentTaskId);
  // A copy made by td_move_task is not a new use of the feature.
  if (args.recurrenceType && args.recurrenceType !== "none" && !args.copyOf) {
    await assertTierFeature("hasRecurringTasks");
  }

  // Get project to generate task code
  const projectQuery = evolu.createQuery((db: any) =>
    db
      .selectFrom("project")
      .select(["id", "code"])
      .where("id", "=", args.projectId as ProjectId)
      .where("isDeleted", "is not", SQLITE_TRUE)
      .limit(1)
  );
  const projectResult = await safeLoadQuery(evolu,projectQuery);
  if (projectResult.length === 0) {
    throw new Error("Project not found");
  }
  const project = projectResult[0] as any;

  // Code derivation and the insert run under one lock per project, or two
  // calls arriving together read the same highest code and both hand out the
  // next one. Released once the insert is applied locally, so the next
  // caller's read already sees it. (TODO-434)
  const waiter = createMutationWaiter();
  const { result, taskCode } = await withTaskCodeLock(`personal:${project.id as string}`, async () => {
    // Get next task number for this project. Exclude soft-deleted tasks so the
    // counter matches the app (max of VISIBLE codes + 1). Counting tombstones
    // made codes jump past deleted duplicates (e.g. straight to 350). (TODO-181)
    const tasksQuery = evolu.createQuery((db: any) =>
      db
        .selectFrom("task")
        .select(["title"])
        .where("projectId", "=", project.id)
        .where("isDeleted", "is not", SQLITE_TRUE)
    );
    const existingTasks = await safeLoadQuery(evolu,tasksQuery);

    const projectCode = project.code || "TASK";
    let taskCode: string;
    const titles = existingTasks.map((t: any) => t.title as string | undefined);
    if (args.code) {
      // Format and uniqueness; the project code is escaped inside, since a code
      // stored before validation may hold regex metacharacters. (TODO-434)
      assertTaskCodeForProject(args.code, projectCode, titles);
      taskCode = args.code;
    } else {
      // A code is derived from the highest one visible here, so a copy that has
      // not caught up hands out one the relay already uses. (TODO-373)
      await assertCopyCanNumberTasks({
        evolu: evolu as unknown as Parameters<typeof assertCopyCanNumberTasks>[0]["evolu"],
        ownerId: getAppOwnerId(),
        mnemonic: process.env.TODOCKO_MNEMONIC,
      });
      taskCode = nextTaskCode(projectCode, titles);
    }

    // Lowest position in the TARGET column, so the new task lands on top like it
    // does in the app (TODO-217). This used to take the global max across every
    // status and append below it, which buried assistant-created tasks.
    // A shared project owns its tasks in the shared instance; writing one here
    // would create a second copy the app never shows. (TODO-318)
    assertNotSharedProject(args.projectId, await loadSharedProjectRefs(evolu), "td_create_task");

    const targetStatus = args.status || "todo";
    const posQuery = evolu.createQuery((db: any) =>
      db
        .selectFrom("task")
        .select(["position"])
        .where("status", "=", targetStatus)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .orderBy("position", "asc")
        .limit(1)
    );
    const posResult = await safeLoadQuery(evolu, posQuery);
    const minPosition = posResult.length > 0 ? ((posResult[0] as any).position ?? 0) : 0;

    // Create task with onSuccess tracking
    const result = evolu.insert("task", {
      projectId: args.projectId as ProjectId,
      title: NonEmptyTrimmedString100.orThrow(taskCode),
      name: args.name ? NonEmptyTrimmedString100.orThrow(args.name) : null,
      description: args.description ? RichTextString.orThrow(args.description) : null,
      status: args.status || "todo",
      priority: args.priority || "medium",
      deadline: args.deadline || null,
      scheduledDate: args.scheduledDate || null,
      assigneeId: args.assigneeId ? (args.assigneeId as UserId) : null,
      estimate: args.estimate ? Int.orThrow(args.estimate) : null,
      position: Int.orThrow(args.copyOf ? args.copyOf.position : topPositionForNewTask(minPosition)),
      completedAt: args.completedAt || null,
      isOnProduction: args.isOnProduction ? SQLITE_TRUE : null,
      isBlocked: args.isBlocked ? SQLITE_TRUE : null,
      blockedReason: args.blockedReason ? NonEmptyTrimmedString1000.orThrow(args.blockedReason) : null,
      ...(args.copyOf?.createdAt ? { originalCreatedAt: args.copyOf.createdAt } : {}),
      recurrenceType: args.recurrenceType || null,
      recurrenceInterval: args.recurrenceInterval ? Int.orThrow(args.recurrenceInterval) : null,
      recurrenceEndDate: args.recurrenceEndDate || null,
      recurrenceDay: recurrenceDayValue(args.recurrenceDay),
      sprintNumber: args.sprintNumber ? Int.orThrow(args.sprintNumber) : null,
      ...(args.parentTaskId ? { parentTaskId: args.parentTaskId as TaskId } : {}),
    } as any, { onSuccess: waiter.onSuccess, onError: waiter.onError });

    // Touch the task with update to set updatedAt (Evolu only sets it on update, not insert)
    // Checked like the insert: a refused touch used to be swallowed. (TODO-534)
    assertMutation("createTask", evolu.update(
      "task",
      { id: result.id, status: args.status || "todo" } as any,
      { onSuccess: waiter.onSuccess, onError: waiter.onError }
    ));

    await waiter.waitForLocal();
    return { result, taskCode };
  });

  logTaskCreate(evolu, result.id);

  // A copy carries its own tags; the defaults are for tasks that start here.
  const appliedTags = args.copyOf ? [] : await applyDefaultTags(evolu, result.id as TaskId, args.projectId);
  // Tier caps live in the browser only; without this a free owner would meet the
  // limit for the first time in the app, after the fact. (TODO-243)
  const tierNote = await freeTierNote(evolu, "task");

  // Wait for onSuccess + network sync
  await waiter.waitForSync();


  return {
    success: true,
    taskId: result.id,
    taskCode,
    ...(appliedTags.length > 0 ? { appliedTags } : {}),
    message: `Task ${taskCode} created successfully${
      appliedTags.length > 0 ? ` with the project's default tags: ${appliedTags.join(", ")}` : ""
    }${tierNote}`,
  };
}

/**
 * Attach the project's default tags to a freshly created task (TODO-239).
 *
 * The app does this by pre-ticking them in the new-task form; here there is no
 * form, so the rows are written straight after the task. Without it, whether a
 * task carries its project's default tags would depend on where it was created,
 * and tasks are routinely created through this server.
 *
 * Deliberately non-fatal: the task itself is already saved, so a failure here is
 * reported through the return value rather than by throwing away a created task.
 */
async function applyDefaultTags(
  evolu: EvoluInstance,
  taskId: TaskId,
  projectId: string,
): Promise<string[]> {
  try {
    const tagsQuery = evolu.createQuery((db: any) =>
      db
        .selectFrom("tag")
        .select(["id", "name", "projectId", "isDefault"])
        .where("isDeleted", "is not", SQLITE_TRUE)
    );
    const rows = await safeLoadQuery(evolu, tagsQuery);
    const defaults = defaultTagIdsForProject(rows as { id: string; projectId?: string | null; isDefault?: unknown }[], projectId);
    if (defaults.length === 0) return [];

    const namesById = new Map((rows as { id: string; name?: string }[]).map((row) => [row.id, row.name ?? row.id]));
    const applied: string[] = [];
    for (const tagId of defaults) {
      const inserted = evolu.insert("taskTag", { taskId, tagId: tagId as TagId });
      // v8 raises on an invalid change instead of returning a Result, so an id
      // here means the tag was queued. Gating on `.ok` meant a new task never
      // reported the project's default tags as applied.
      if (inserted.id) applied.push(namesById.get(tagId) ?? tagId);
    }
    return applied;
  } catch {
    return [];
  }
}

async function updateTask(
  evolu: EvoluInstance,
  args: {
    id: string;
    name?: string;
    description?: string;
    status?: string;
    priority?: string;
    deadline?: string | null;
    scheduledDate?: string | null;
    assigneeId?: string | null;
    isBlocked?: boolean;
    blockedReason?: string;
    estimate?: number;
    isOnProduction?: boolean;
    deploymentStageId?: string | null;
    recurrenceType?: string;
    recurrenceInterval?: number;
    recurrenceEndDate?: string | null;
    recurrenceDay?: string | null;
    sprintNumber?: number | null;
    parentTaskId?: string | null;
    completedAt?: string | null;
    isDeleted?: boolean;
    moveTo?: MoveWithinInstance;
  }
) {
  // Switching recurrence off stays possible on every plan. (TODO-563)
  if (args.recurrenceType && args.recurrenceType !== "none") {
    await assertTierFeature("hasRecurringTasks");
  }

  // An id nobody has is not an error for Evolu, it is an insert. (TODO-292)
  await assertRowExists(evolu, "task", args.id, "Task");
  if (args.assigneeId) await assertRowExists(evolu, "user", args.assigneeId, "Assignee", undefined, true);
  if (args.parentTaskId) await assertValidParent(evolu, args.parentTaskId, args.id);

  // Validate field lengths up-front for clear errors (Evolu caps these).
  assertMaxLength(args.name, 100, "name");
  assertMaxLength(args.description, MAX_RICH_TEXT_LENGTH, "description");
  assertMaxLength(args.blockedReason, 1000, "blockedReason");

  const updates: Record<string, unknown> = {
    id: args.id as TaskId,
  };

  if (args.isDeleted !== undefined) {
    // Restore (false) must write 0, not null: the task.isDeleted column is a
    // non-nullable SqliteBoolean (0|1), so Evolu's update validator rejects
    // null. Read queries filter `isDeleted is not 1`, so 0 == visible again.
    updates.isDeleted = (args.isDeleted ? SQLITE_TRUE : (0 as unknown as typeof SQLITE_TRUE));
  }

  if (args.moveTo) {
    updates.projectId = args.moveTo.projectId as ProjectId;
    if (args.moveTo.title) updates.title = NonEmptyTrimmedString100.orThrow(args.moveTo.title);
  }
  if (args.name !== undefined) {
    updates.name = args.name ? NonEmptyTrimmedString100.orThrow(args.name) : null;
  }
  if (args.description !== undefined) {
    updates.description = args.description ? RichTextString.orThrow(args.description) : null;
  }
  if (args.status !== undefined) {
    // completedAt is decided below, once the task's previous status is known.
    updates.status = args.status;
  }
  if (args.priority !== undefined) {
    updates.priority = args.priority;
  }
  if (args.deadline !== undefined) {
    updates.deadline = args.deadline;
  }
  if (args.scheduledDate !== undefined) {
    updates.scheduledDate = args.scheduledDate;
  }
  if (args.assigneeId !== undefined) {
    updates.assigneeId = args.assigneeId ? (args.assigneeId as UserId) : null;
  }
  if (args.isBlocked !== undefined) {
    updates.isBlocked = args.isBlocked ? SQLITE_TRUE : null;
  }
  if (args.blockedReason !== undefined) {
    updates.blockedReason = args.blockedReason ? NonEmptyTrimmedString1000.orThrow(args.blockedReason) : null;
  }
  if (args.estimate !== undefined) {
    updates.estimate = args.estimate ? Int.orThrow(args.estimate) : null;
  }
  if (args.isOnProduction !== undefined) {
    updates.isOnProduction = args.isOnProduction ? SQLITE_TRUE : null;
  }
  if (args.deploymentStageId !== undefined) {
    updates.deploymentStageId = args.deploymentStageId ? (args.deploymentStageId as DeploymentStageId) : null;
  }
  if (args.recurrenceType !== undefined) {
    updates.recurrenceType = args.recurrenceType || null;
  }
  if (args.recurrenceInterval !== undefined) {
    updates.recurrenceInterval = args.recurrenceInterval ? Int.orThrow(args.recurrenceInterval) : null;
  }
  if (args.recurrenceEndDate !== undefined) {
    updates.recurrenceEndDate = args.recurrenceEndDate || null;
  }
  if (args.recurrenceDay !== undefined) {
    updates.recurrenceDay = recurrenceDayValue(args.recurrenceDay);
  }
  if (args.sprintNumber !== undefined) {
    updates.sprintNumber = args.sprintNumber ? Int.orThrow(args.sprintNumber) : null;
  }
  if (args.parentTaskId !== undefined) {
    updates.parentTaskId = args.parentTaskId ? (args.parentTaskId as TaskId) : null;
  }

  // Load existing task to diff for activity log (best-effort — never fail update on this)
  let oldTask: Record<string, unknown> = {};
  try {
    const oldQuery = evolu.createQuery((db: any) =>
      db.selectFrom("task")
        .select([...TRACKED_TASK_FIELDS])
        .where("id", "=", args.id as TaskId)
        .limit(1)
    );
    const rows = await safeLoadQuery(evolu, oldQuery);
    if (rows && rows.length > 0) oldTask = rows[0] as Record<string, unknown>;
  } catch {
    // ignore — activity log just won't have diff
  }

  // The app's rule (TODO-437, ported in TODO-112): a status write is not
  // always a status change, and rewriting the column would move the
  // completion time and add a message to the owner's history for nothing.
  // A failed `oldTask` load leaves it alone, which is the safe direction.
  const settleCompletedAt = (): void => {
    const completedAt = resolveCompletedAt({
      status: updates.status as string | undefined,
      previousStatus: (oldTask.status as string) ?? null,
      completedAt: args.completedAt,
    });
    if (completedAt !== undefined) updates.completedAt = completedAt;
  };

  // Guard the task's own project and any project it is being moved into:
  // moving a personal task into a shared project is the same fault arriving
  // from the other side. `projectId` is not in TRACKED_TASK_FIELDS, so the
  // diff query above does not carry it and it has to be read here. (TODO-318)
  {
    const sharedRefs = await loadSharedProjectRefs(evolu);
    if (sharedRefs.length > 0) {
      const projQuery = evolu.createQuery((db: any) =>
        db.selectFrom("task").select(["projectId"]).where("id", "=", args.id as TaskId).limit(1),
      );
      const projRows = await safeLoadQuery(evolu, projQuery);
      const currentProjectId = projRows.length > 0 ? (projRows[0] as any).projectId : null;
      assertNotSharedProject(currentProjectId, sharedRefs, "td_update_task");
      assertNotSharedProject(updates.projectId, sharedRefs, "td_update_task");
    }
  }

  /*
   * A recurring task marked done comes back, as it does in the app. (TODO-420)
   *
   * The recurrence fields are read from the row, overridden by any this same
   * call is setting, so "set weekly and mark done" in one call recurs on the
   * new rule rather than the stored one.
   */
  let recurrenceNote: string | null = null;
  if (args.status === "done") {
    const recQuery = evolu.createQuery((db: any) =>
      db.selectFrom("task")
        .select(["recurrenceType", "recurrenceInterval", "recurrenceEndDate", "recurrenceDay", "deadline"])
        .where("id", "=", args.id as TaskId)
        .limit(1)
    );
    const recRows = await safeLoadQuery(evolu, recQuery);
    const row = (recRows[0] ?? {}) as Record<string, unknown>;
    const pick = <T>(key: string): T | null =>
      (key in updates ? updates[key] : row[key]) as T | null;
    const outcome = onMarkedDone({
      recurrenceType: pick<string>("recurrenceType"),
      recurrenceInterval: pick<number>("recurrenceInterval"),
      recurrenceEndDate: pick<string>("recurrenceEndDate"),
      recurrenceDay: pick<number>("recurrenceDay"),
      deadline: pick<string>("deadline"),
    });
    applyDoneOutcome(updates, outcome);
    if (outcome.kind === "reset") recurrenceNote = `Recurring task reset to ${outcome.nextDeadline}`;
    if (outcome.kind === "expired") recurrenceNote = "Recurrence has ended, the task stays done";
  }

  // After the recurrence block, which may settle the status on "recurring".
  settleCompletedAt();

  const waiter = createMutationWaiter();
  const store = () =>
    assertMutation("updateTask", evolu.update("task", updates as any, { onSuccess: waiter.onSuccess, onError: waiter.onError }));
  const writeChild: WriteRow = (table, values) => {
    evolu.update(table as "taskLink", values as any, { onSuccess: waiter.onSuccess, onError: waiter.onError });
  };

  // `isDeleted` is the bin, not just a flag: the app lists a task there by
  // `deletedAt`, and takes and returns its rows with it. (TODO-563)
  const trash = args.isDeleted === undefined ? null : await readTrashState({ evolu }, args.id);
  if (trash && args.isDeleted) {
    // No way to answer for the sub-tasks here, so a parent is refused.
    if (!trash.isDeleted) await planDeletion({ evolu }, [args.id]);
    updates.deletedAt = trash.deletedAt ?? new Date().toISOString();
    await deleteTaskRows({ evolu }, args.id, writeChild);
    store();
    if (!trash.isDeleted) logTaskDelete(evolu, args.id);
  } else if (trash?.isDeleted) {
    await withTaskCodeLock(`personal:${trash.projectId}`, async () => {
      updates.deletedAt = null;
      const code = await codeForRestoredTask({ evolu }, trash.projectId);
      if (code) updates.title = NonEmptyTrimmedString100.orThrow(code);
      store();
      await waiter.waitForLocal();
    });
    await restoreTaskRows({ evolu }, args.id, trash.deletedAt, writeChild);
  } else {
    store();
  }

  logTaskUpdate(evolu, args.id, oldTask, updates);

  await waiter.waitForSync();


  return {
    success: true,
    message: recurrenceNote ? `Task updated successfully. ${recurrenceNote}.` : `Task updated successfully`,
    ...(trash?.isDeleted && updates.title ? { taskCode: updates.title } : {}),
    ...(recurrenceNote ? { recurrence: recurrenceNote } : {}),
  };
}

async function searchTasks(
  evolu: EvoluInstance,
  args: { query: string; limit?: number; includeShared?: boolean }
) {
  const searchQuery = args.query.toLowerCase();
  const limit = args.limit || 20;
  const matches = (t: any) =>
    (t.title || "").toLowerCase().includes(searchQuery) ||
    (t.name || "").toLowerCase().includes(searchQuery) ||
    (t.description || "").toLowerCase().includes(searchQuery);

  // Query tasks without LEFT JOINs (Evolu loadQuery hangs with joins)
  const query = evolu.createQuery((db: any) =>
    db
      .selectFrom("task")
      .select([
        "id",
        "title",
        "name",
        "description",
        "status",
        "priority",
        "projectId",
      ])
      .where("isDeleted", "is not", SQLITE_TRUE)
  );

  const allTasks = await safeLoadQuery(evolu,query);

  const filtered = allTasks.filter(matches);

  // Shared projects were invisible here: the search read only the personal
  // instance, so a task in a joined project could not be found by any query.
  // (TODO-112)
  const sharedMatches = args.includeShared === false
    ? null
    : await withAllSharedOwners(evolu, async ({ projectEvolu, ownerIds, byOwnerId }) => {
        const q = projectEvolu.createQuery((db: any) =>
          db
            .selectFrom("task")
            .select(["id", "ownerId", "title", "name", "description", "status", "priority", "projectId"])
            .where("isDeleted", "is not", SQLITE_TRUE)
            .where("ownerId", "in", ownerIds)
        );
        const rows = ((await projectEvolu.loadQuery(q)) as any[]).filter(
          (t) => byOwnerId.has(t.ownerId as string)
        );
        return rows.filter(matches).map((t) => {
          const meta = byOwnerId.get(t.ownerId as string)!;
          return {
            id: t.id,
            code: t.title,
            name: t.name,
            status: t.status,
            priority: t.priority,
            sharedOwnerId: meta.sharedOwnerId,
            project: { id: meta.projectId, name: meta.name, code: meta.code, color: meta.color, isShared: true },
          };
        });
      });

  const shared = sharedMatches ?? [];
  // The personal half fills the limit first, so a shared result is only
  // dropped when there were already `limit` personal matches.
  const limited = filtered.slice(0, limit);
  const sharedLimited = shared.slice(0, Math.max(0, limit - limited.length));

  // Enrich with project data
  const projectIds = new Set<string>();
  for (const t of limited as any[]) {
    if (t.projectId) projectIds.add(t.projectId);
  }
  const projectsMap = await loadProjectsMap(evolu, projectIds);

  return {
    count: limited.length + sharedLimited.length,
    totalMatches: filtered.length + shared.length,
    sharedSearched: sharedMatches !== null,
    tasks: [
      ...limited.map((t: any) => {
        const project = projectsMap.get(t.projectId);
        return {
          id: t.id,
          code: t.title,
          name: t.name,
          status: t.status,
          priority: t.priority,
          project: project
            ? { id: t.projectId, name: project.name, code: project.code, color: project.color }
            : null,
        };
      }),
      ...sharedLimited,
    ],
  };
}

async function bulkUpdateTasks(
  evolu: EvoluInstance,
  args: {
    taskIds: string[];
    status?: string;
    priority?: string;
    assigneeId?: string | null;
    deploymentStageId?: string | null;
    sprintNumber?: number | null;
  }
) {
  await assertTierFeature("hasBulkActions");
  if (!args.taskIds || args.taskIds.length === 0) {
    throw new Error("taskIds array is required and must not be empty");
  }

  if (args.assigneeId) await assertRowExists(evolu, "user", args.assigneeId, "Assignee", undefined, true);

  let successCount = 0;
  let skippedCount = 0;
  // Counted and reported separately from `skipped`. The loop below swallows
  // every throw into "skipped", so a guard error raised in there would vanish
  // into a number that also means "id not found" - and a bulk update is
  // exactly how a shared project would get written wholesale. (TODO-318)
  const blockedShared: string[] = [];
  const sharedRefs = await loadSharedProjectRefs(evolu);

  let recurringReset = 0;
  const waiter = createMutationWaiter();
  for (const taskId of args.taskIds) {
    try {
      const updates: Record<string, unknown> = {
        id: taskId as TaskId,
      };

      if (args.status !== undefined) {
        // Decided below, once this task's previous status is known.
        updates.status = args.status;
      }
      if (args.priority !== undefined) {
        updates.priority = args.priority;
      }
      if (args.assigneeId !== undefined) {
        updates.assigneeId = args.assigneeId ? (args.assigneeId as UserId) : null;
      }
      if (args.deploymentStageId !== undefined) {
        updates.deploymentStageId = args.deploymentStageId ? (args.deploymentStageId as DeploymentStageId) : null;
      }
      if (args.sprintNumber !== undefined) {
        updates.sprintNumber = args.sprintNumber ? Int.orThrow(args.sprintNumber) : null;
      }

      // The row has to exist. v8's update() validates the shape of the change
      // and nothing else, and the worker writes it with `on conflict do
      // update`, so an unknown id creates a NEW row rather than failing - a
      // phantom task nobody asked for, reported as a success. The old-state
      // read below was already happening for the activity diff; making it
      // authoritative costs nothing. (TODO-285)
      const oldQuery = evolu.createQuery((db: any) =>
        db.selectFrom("task")
          .select([...TRACKED_TASK_FIELDS, "projectId"])
          .where("id", "=", taskId as TaskId)
          .where("isDeleted", "is not", SQLITE_TRUE)
          .limit(1)
      );
      const rows = await safeLoadQuery(evolu, oldQuery);
      if (!rows || rows.length === 0) {
        skippedCount++;
        continue;
      }
      const oldTask = rows[0] as Record<string, unknown>;

      if (sharedRefs.length > 0) {
        try {
          assertNotSharedProject(oldTask.projectId, sharedRefs, "td_bulk_update_tasks");
        } catch {
          blockedShared.push(taskId);
          continue;
        }
      }

      // Bulk was the other way past the fix: mark twenty tasks done and every
      // recurring one among them stopped recurring. (TODO-420)
      if (args.status === "done") {
        const recQuery = evolu.createQuery((db: any) =>
          db.selectFrom("task")
            .select(["recurrenceType", "recurrenceInterval", "recurrenceEndDate", "recurrenceDay", "deadline"])
            .where("id", "=", taskId as TaskId)
            .limit(1)
        );
        const rec = ((await safeLoadQuery(evolu, recQuery))[0] ?? {}) as Record<string, unknown>;
        const outcome = onMarkedDone({
          recurrenceType: (rec.recurrenceType as string) ?? null,
          recurrenceInterval: (rec.recurrenceInterval as number) ?? null,
          recurrenceEndDate: (rec.recurrenceEndDate as string) ?? null,
          recurrenceDay: (rec.recurrenceDay as number) ?? null,
          deadline: (rec.deadline as string) ?? null,
        });
        applyDoneOutcome(updates, outcome);
        if (outcome.kind === "reset") recurringReset++;
      }

      const completedAt = resolveCompletedAt({
        status: updates.status as string | undefined,
        previousStatus: (oldTask.status as string) ?? null,
      });
      if (completedAt !== undefined) updates.completedAt = completedAt;

      evolu.update("task", updates as any, { onSuccess: waiter.onSuccess, onError: waiter.onError });
      logTaskUpdate(evolu, taskId, oldTask, updates);
      successCount++;
    } catch {
      skippedCount++;
    }
  }

  // `waitForSync()` on its own is a delay, not an answer: it cannot tell a
  // stored batch from a refused one, so the caller used to hear
  // `successCount: 20` for twenty writes that never landed. The shared twin
  // has armed its batch from a waiter since TODO-434. (TODO-523)
  //
  // The waiter does fire. An audit note once claimed otherwise, from a stale
  // local node_modules holding Evolu 8.27, whose MutationOptions knows only
  // onComplete. The lockfile pins 8.28, which declares and calls both
  // callbacks, so `npm ci` - CI and the release build - has them. (TODO-529)
  if (successCount > 0) await waiter.waitForSync();
  else await waitForSync();

  return {
    success: true,
    successCount,
    skippedCount,
    blockedSharedCount: blockedShared.length,
    blockedSharedTaskIds: blockedShared,
    // How many of the "done" ones were recurring and came back, so the caller
    // is not surprised to find them in the recurring column. (TODO-420)
    ...(recurringReset > 0 ? { recurringResetCount: recurringReset } : {}),
    message:
      `Bulk update complete: ${successCount} updated, ${skippedCount} skipped` +
      (blockedShared.length > 0
        ? `, ${blockedShared.length} refused because they belong to a shared project - use td_bulk_update_shared_tasks for those (TODO-318)`
        : ""),
  };
}

async function bulkDeleteTasks(
  evolu: EvoluInstance,
  args: { taskIds: string[]; subtasks?: SubtaskChoice }
) {
  await assertTierFeature("hasBulkActions");
  if (!args.taskIds || args.taskIds.length === 0) {
    throw new Error("taskIds array is required and must not be empty");
  }

  // Before the loop, where a refusal would only count as "skipped".
  const plan = await planDeletion({ evolu }, args.taskIds, args.subtasks);
  await detachFromParent(evolu, plan.detach);

  let successCount = 0;
  let skippedCount = 0;

  const waiter = createMutationWaiter();
  for (const taskId of plan.order) {
    try {
      // Existence first, for the same reason as the bulk update: deleting an id
      // that is not there would create a tombstone row for a task that never
      // existed, and report it deleted. (TODO-285)
      const existsQuery = evolu.createQuery((db: any) =>
        db.selectFrom("task")
          .select(["id"])
          .where("id", "=", taskId as TaskId)
          .where("isDeleted", "is not", SQLITE_TRUE)
          .limit(1)
      );
      const found = await safeLoadQuery(evolu, existsQuery);
      if (!found || found.length === 0) {
        skippedCount++;
        continue;
      }

      // Same cascade as the single delete and the app. (TODO-206)
      await deleteTaskRows({ evolu }, taskId, (table, values) => {
        evolu.update(table as "taskLink", values as any, { onSuccess: waiter.onSuccess, onError: waiter.onError });
      });

      evolu.update(
        "task",
        { id: taskId as TaskId, isDeleted: SQLITE_TRUE, deletedAt: new Date().toISOString() } as any,
        { onSuccess: waiter.onSuccess, onError: waiter.onError },
      );
      logTaskDelete(evolu, taskId);
      successCount++;
    } catch {
      skippedCount++;
    }
  }

  // See bulkUpdateTasks: a bare waitForSync() cannot tell a stored batch
  // from a refused one. (TODO-523)
  if (successCount > 0) await waiter.waitForSync();
  else await waitForSync();

  return {
    success: true,
    successCount,
    skippedCount,
    detachedSubtasks: plan.detach.length,
    message: `Bulk delete complete: ${successCount} deleted, ${skippedCount} skipped`,
  };
}

/** Sub-tasks that outlive their parent, stored before the parent goes. */
async function detachFromParent(evolu: EvoluInstance, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const waiter = createMutationWaiter();
  for (const id of ids) {
    assertMutation("detachFromParent", evolu.update("task", { id: id as TaskId, parentTaskId: null } as any, { onSuccess: waiter.onSuccess, onError: waiter.onError }));
  }
  await waiter.waitForLocal();
}

async function deleteTask(evolu: EvoluInstance, args: { id: string; subtasks?: SubtaskChoice }) {
  if (!args.id) {
    throw new Error("id is required");
  }

  // Verify the task exists (and grab its code for the message).
  const taskQuery = evolu.createQuery((db: any) =>
    db
      .selectFrom("task")
      .select(["id", "title"])
      .where("id", "=", args.id as TaskId)
      .where("isDeleted", "is not", SQLITE_TRUE)
      .limit(1)
  );
  const found = await safeLoadQuery(evolu, taskQuery);
  if (found.length === 0) {
    throw new Error("Task not found");
  }
  const code = (found[0] as any).title as string;

  // Sub-tasks first, each through this same function, so a refused one stops
  // here and the parent stays.
  const plan = await planDeletion({ evolu }, [args.id], args.subtasks);
  const subtaskIds = plan.order.filter((id) => id !== args.id);
  for (const id of subtaskIds) await deleteTask(evolu, { id });
  await detachFromParent(evolu, plan.detach);

  // Everything that belongs to the task goes with it, attachment content
  // excepted, so a restored task still has its files. (TODO-206, TODO-563)
  const waiter = createMutationWaiter();
  await deleteTaskRows({ evolu }, args.id, (table, values) => {
    evolu.update(table as "taskLink", values as any, { onSuccess: waiter.onSuccess, onError: waiter.onError });
  });
  assertMutation("deleteTask", evolu.update("task", { id: args.id as TaskId, isDeleted: SQLITE_TRUE, deletedAt: new Date().toISOString() } as any, { onSuccess: waiter.onSuccess, onError: waiter.onError }));
  logTaskDelete(evolu, args.id);

  await waiter.waitForSync();

  return {
    success: true,
    deletedSubtasks: subtaskIds.length,
    detachedSubtasks: plan.detach.length,
    message: `Task ${code} deleted successfully`,
  };
}
