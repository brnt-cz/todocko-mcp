import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { NonEmptyTrimmedString100, String as EvoluString, Int } from "@evolu/common";
import { SQLITE_TRUE, type ProjectId, type EvoluInstance } from "../evolu.js";
import { createMutationWaiter , assertMutation, assertRowExists, assertValidProjectCode, assertMaxLength, MAX_NAME_LENGTH } from "./helpers.js";
import { freeTierNote } from "./tierWarning.js";

export const projectTools: Tool[] = [
  {
    name: "td_list_projects",
    description: "List all projects in Todocko. Returns project id, name, code, color, and status.",
    inputSchema: {
      type: "object",
      properties: {
        includeArchived: {
          type: "boolean",
          description: "Include archived projects (default: false)",
        },
      },
    },
  },
  {
    name: "td_get_project",
    description: "Get a specific project by ID or code",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Project ID",
        },
        code: {
          type: "string",
          description: "Project code (e.g., 'TODO', 'PROJ')",
        },
      },
    },
  },
  {
    name: "td_create_project",
    description: "Create a new project",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Project name (required)",
        },
        code: {
          type: "string",
          description: "Project code (e.g., 'TODO', 'PROJ'), upper-case letters and digits only (A-Z, 0-9), used in task codes like TODO-1",
        },
        color: {
          type: "string",
          description: "Hex color (e.g., '#3b82f6', default: '#6b7280')",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "td_update_project",
    description: "Update an existing project",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Project ID (required)",
        },
        name: {
          type: "string",
          description: "New project name",
        },
        code: {
          type: "string",
          description: "New project code, upper-case letters and digits only (A-Z, 0-9)",
        },
        color: {
          type: "string",
          description: "New hex color",
        },
        isArchived: {
          type: "boolean",
          description: "Archive or unarchive the project",
        },
        isHiddenFromFilters: {
          type: "boolean",
          description: "Hide project from dashboard filters",
        },
        autoApproveMembers: {
          type: "boolean",
          description:
            "Not settable here: the setting belongs to the shared project, so use " +
            "td_update_shared_project. Still declared so that passing it is refused rather than ignored.",
        },
        isDeleted: {
          type: "boolean",
          description:
            "Set false to restore a project from the Trash. Tasks already support this; " +
            "projects did not, so a project deleted through MCP could not be brought back through MCP.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "td_delete_project",
    description: "Delete a project (soft delete). Tasks are NOT deleted — reassign them first.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Project ID (required)",
        },
      },
      required: ["id"],
    },
  },
];

export async function handleProjectTool(
  name: string,
  args: Record<string, unknown>,
  evolu: EvoluInstance
): Promise<unknown> {
  switch (name) {
    case "td_list_projects":
      return listProjects(evolu, args as { includeArchived?: boolean });
    case "td_get_project":
      return getProject(evolu, args as { id?: string; code?: string });
    case "td_create_project":
      return createProject(evolu, args as { name: string; code?: string; color?: string });
    case "td_update_project":
      return updateProject(evolu, args as { id: string; name?: string; code?: string; color?: string; isArchived?: boolean; isHiddenFromFilters?: boolean; autoApproveMembers?: boolean; isDeleted?: boolean });
    case "td_delete_project":
      return deleteProject(evolu, args as { id: string });
    default:
      return undefined;
  }
}

async function listProjects(
  evolu: EvoluInstance,
  args: { includeArchived?: boolean }
) {
  const query = evolu.createQuery((db: any) => {
    let q = db
      .selectFrom("project")
      .select(["id", "name", "code", "color", "isArchived", "isHiddenFromFilters", "position"])
      .where("isDeleted", "is not", SQLITE_TRUE)
      .orderBy("position", "asc");

    if (!args.includeArchived) {
      q = q.where("isArchived", "is not", SQLITE_TRUE);
    }

    return q;
  });

  const result = await evolu.loadQuery(query);
  return {
    count: result.length,
    projects: result.map((p: any) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      color: p.color,
      isArchived: p.isArchived === SQLITE_TRUE,
      isHiddenFromFilters: p.isHiddenFromFilters === SQLITE_TRUE,
    })),
  };
}

async function getProject(
  evolu: EvoluInstance,
  args: { id?: string; code?: string }
) {
  if (!args.id && !args.code) {
    throw new Error("Either id or code is required");
  }

  const query = evolu.createQuery((db: any) => {
    let q = db
      .selectFrom("project")
      .select(["id", "name", "code", "color", "isArchived", "isHiddenFromFilters", "position"])
      .where("isDeleted", "is not", SQLITE_TRUE);

    if (args.id) {
      q = q.where("id", "=", args.id as ProjectId);
    } else if (args.code) {
      q = q.where("code", "=", args.code as unknown as typeof NonEmptyTrimmedString100.Output);
    }

    return q.limit(1);
  });

  const result = await evolu.loadQuery(query);
  if (result.length === 0) {
    return { error: "Project not found" };
  }

  const p = result[0] as any;
  return {
    id: p.id,
    name: p.name,
    code: p.code,
    color: p.color,
    isArchived: p.isArchived === SQLITE_TRUE,
    isHiddenFromFilters: p.isHiddenFromFilters === SQLITE_TRUE,
  };
}

async function createProject(
  evolu: EvoluInstance,
  args: { name: string; code?: string; color?: string }
) {
  assertMaxLength(args.name, MAX_NAME_LENGTH, "name");
  // The app accepts only A-Z and 0-9 here; anything else gives task codes the
  // app does not recognise as codes. (TODO-434)
  assertValidProjectCode(args.code);

  // Get max position
  const posQuery = evolu.createQuery((db: any) =>
    db.selectFrom("project").select(["position"]).orderBy("position", "desc").limit(1)
  );
  const posResult = await evolu.loadQuery(posQuery);
  const maxPosition = posResult.length > 0 ? ((posResult[0] as any).position || 0) : 0;

  const waiter = createMutationWaiter();
  const result = evolu.insert("project", {
    name: NonEmptyTrimmedString100.orThrow(args.name),
    code: args.code ? NonEmptyTrimmedString100.orThrow(args.code) : null,
    color: EvoluString.orThrow(args.color || "#6b7280"),
    isArchived: null,
    isHiddenFromFilters: null,
    position: Int.orThrow(maxPosition + 1),
  }, { onSuccess: waiter.onSuccess, onError: waiter.onError });

  await waiter.waitForSync();

  return {
    success: true,
    projectId: result.id,
    message: `Project "${args.name}" created successfully${await freeTierNote(evolu, "project")}`,
  };
}

async function updateProject(
  evolu: EvoluInstance,
  args: { id: string; name?: string; code?: string; color?: string; isArchived?: boolean; isHiddenFromFilters?: boolean; autoApproveMembers?: boolean; isDeleted?: boolean }
) {
  // Same rule as td_create_project. (TODO-434)
  assertValidProjectCode(args.code);
  // An id nobody has is not an error for Evolu, it is an insert. (TODO-292)
  await assertRowExists(evolu, "project", args.id, "Project");

  const updates: Record<string, unknown> = {
    id: args.id as ProjectId,
  };

  if (args.name !== undefined) {
    updates.name = NonEmptyTrimmedString100.orThrow(args.name);
  }
  if (args.code !== undefined) {
    updates.code = args.code ? NonEmptyTrimmedString100.orThrow(args.code) : null;
  }
  if (args.color !== undefined) {
    updates.color = EvoluString.orThrow(args.color);
  }
  if (args.isArchived !== undefined) {
    updates.isArchived = args.isArchived ? SQLITE_TRUE : null;
  }
  if (args.isHiddenFromFilters !== undefined) {
    updates.isHiddenFromFilters = args.isHiddenFromFilters ? SQLITE_TRUE : null;
  }
  if (args.autoApproveMembers !== undefined) {
    // The app reads this from the SHARED project row (ProjectsView.vue), never
    // from the personal one. Writing it here was accepted and then read by
    // nobody, which is the silent kind of wrong: the call reported success and
    // the switch in the app never moved. (TODO-112, round XI)
    throw new Error(
      "autoApproveMembers lives on the shared project, not on the personal row. " +
        "Use td_update_shared_project with the project's sharedOwnerId.",
    );
  }
  if (args.isDeleted !== undefined) {
    // `deletedAt` must move with it, not just `isDeleted`: the app's Trash
    // filters on the timestamp (`isInTrashWindow`), so clearing one without the
    // other leaves a project that is neither listed nor in the bin. Deleting
    // sets both, restoring clears both. (TODO-415)
    updates.isDeleted = args.isDeleted ? SQLITE_TRUE : null;
    updates.deletedAt = args.isDeleted ? new Date().toISOString() : null;
  }

  const waiter = createMutationWaiter();
  assertMutation("updateProject", evolu.update("project", updates as any, { onSuccess: waiter.onSuccess, onError: waiter.onError }));

  await waiter.waitForSync();

  return {
    success: true,
    message: `Project updated successfully`,
  };
}

async function deleteProject(evolu: EvoluInstance, args: { id: string }) {
  // An unknown id used to be reported as deleted, and v8's update() would
  // have inserted a phantom row under it that syncs to every device. The
  // shared twins got this guard in TODO-434; the personal ones did not, and
  // the test only looked at names starting with deleteShared. (TODO-523)
  await assertRowExists(evolu, "project", args.id, "Project");

  // `deletedAt` is what puts the row in the app's Trash: useTrash.ts filters on
  // it (`isInTrashWindow(p.deletedAt)`) and restoreProject clears it. Setting
  // only `isDeleted` hid the project from every list with no way back — the
  // same defect fixed for tasks in v1.2.3, which left projects behind.
  // Matches the app's useDatabase.deleteProject, which does not cascade.
  // (TODO-112)
  const waiter = createMutationWaiter();
  assertMutation("deleteProject",
    evolu.update("project", {
      id: args.id as ProjectId,
      isDeleted: SQLITE_TRUE,
      deletedAt: new Date().toISOString(),
    } as any, { onSuccess: waiter.onSuccess, onError: waiter.onError })
  );

  await waiter.waitForSync();

  return {
    success: true,
    message: "Project deleted successfully",
  };
}
