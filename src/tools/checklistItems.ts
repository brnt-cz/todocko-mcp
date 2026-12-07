import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { NonEmptyTrimmedString1000, Int } from "@evolu/common";
import { SQLITE_TRUE, type TaskId, type ChecklistItemId, type EvoluInstance } from "../evolu.js";
import { createMutationWaiter , assertMutation, assertRowExists } from "./helpers.js";
import { logActivity } from "../utils/activityLog.js";

export const checklistItemTools: Tool[] = [
  {
    name: "td_list_checklist_items",
    description: "List checklist items for a specific task",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "Task ID (required)",
        },
      },
      required: ["taskId"],
    },
  },
  {
    name: "td_create_checklist_item",
    description: "Add a checklist item to a task",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "Task ID (required)",
        },
        title: {
          type: "string",
          description: "Checklist item text (required)",
        },
        isChecked: {
          type: "boolean",
          description: "Whether the item is checked (default: false)",
        },
        position: {
          type: "number",
          description: "Position (default: appended to the end)",
        },
      },
      required: ["taskId", "title"],
    },
  },
  {
    name: "td_update_checklist_item",
    description: "Update a checklist item (toggle check, rename, reorder)",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Checklist item ID (required)",
        },
        title: {
          type: "string",
          description: "New title",
        },
        isChecked: {
          type: "boolean",
          description: "Check/uncheck the item",
        },
        position: {
          type: "number",
          description: "New position for reordering",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "td_delete_checklist_item",
    description: "Delete a checklist item (soft delete)",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Checklist item ID (required)",
        },
      },
      required: ["id"],
    },
  },
];

export async function handleChecklistItemTool(
  name: string,
  args: Record<string, unknown>,
  evolu: EvoluInstance
): Promise<unknown> {
  switch (name) {
    case "td_list_checklist_items":
      return listChecklistItems(evolu, args as { taskId: string });
    case "td_create_checklist_item":
      return createChecklistItem(evolu, args as { taskId: string; title: string; isChecked?: boolean; position?: number });
    case "td_update_checklist_item":
      return updateChecklistItem(evolu, args as { id: string; title?: string; isChecked?: boolean; position?: number });
    case "td_delete_checklist_item":
      return deleteChecklistItem(evolu, args as { id: string });
    default:
      return undefined;
  }
}

async function listChecklistItems(evolu: EvoluInstance, args: { taskId: string }) {
  const query = evolu.createQuery((db: any) =>
    db
      .selectFrom("checklistItem")
      .select(["id", "title", "isChecked", "position"])
      .where("taskId", "=", args.taskId as TaskId)
      .where("isDeleted", "is not", SQLITE_TRUE)
      .orderBy("position", "asc")
  );

  const result = await evolu.loadQuery(query);
  const total = result.length;
  const checked = result.filter((i: any) => i.isChecked === SQLITE_TRUE).length;

  return {
    count: total,
    checked,
    unchecked: total - checked,
    items: result.map((i: any) => ({
      id: i.id,
      title: i.title,
      isChecked: i.isChecked === SQLITE_TRUE,
      position: i.position,
    })),
  };
}

async function createChecklistItem(
  evolu: EvoluInstance,
  args: { taskId: string; title: string; isChecked?: boolean; position?: number }
) {
  // The task has to exist, and not be in the bin. Without this the row is
  // written against an id nothing resolves: every listing goes through taskId,
  // so nobody ever reads it back, while the tool answers `success` with an id.
  // Measured before this: one orphan row in taskComment and one in
  // checklistItem from two calls with a made-up task id. td_add_worklog has
  // refused this since TODO-90 M12; these two never did. (TODO-300)
  await assertRowExists(evolu, "task", args.taskId, "Task", undefined, true);

  // Get max position for this task
  const posQuery = evolu.createQuery((db: any) =>
    db
      .selectFrom("checklistItem")
      .select(["position"])
      .where("taskId", "=", args.taskId as TaskId)
      .where("isDeleted", "is not", SQLITE_TRUE)
      .orderBy("position", "desc")
      .limit(1)
  );
  const posResult = await evolu.loadQuery(posQuery);
  const maxPosition = posResult.length > 0 ? ((posResult[0] as any).position || 0) : 0;
  // The shared twin has taken an explicit position all along; this one derived
  // it and gave the caller no say. (TODO-302)
  const position = args.position !== undefined ? args.position : maxPosition + 1;

  const waiter = createMutationWaiter();
  const result = evolu.insert("checklistItem", {
    taskId: args.taskId as TaskId,
    title: NonEmptyTrimmedString1000.orThrow(args.title),
    isChecked: args.isChecked ? SQLITE_TRUE : null,
    position: Int.orThrow(position),
  }, { onSuccess: waiter.onSuccess, onError: waiter.onError });


  logActivity(evolu, {
    taskId: args.taskId,
    action: "added",
    entityType: "checklistItem",
    newValue: args.title,
  });

  await waiter.waitForSync();

  return {
    success: true,
    itemId: result.id,
    message: `Checklist item created successfully`,
  };
}

async function updateChecklistItem(
  evolu: EvoluInstance,
  args: { id: string; title?: string; isChecked?: boolean; position?: number }
) {
  // An id nobody has is not an error for Evolu, it is an insert. (TODO-292)
  await assertRowExists(evolu, "checklistItem", args.id, "Checklist item");

  const updates: Record<string, unknown> = {
    id: args.id as ChecklistItemId,
  };

  if (args.title !== undefined) {
    updates.title = NonEmptyTrimmedString1000.orThrow(args.title);
  }
  if (args.isChecked !== undefined) {
    updates.isChecked = args.isChecked ? SQLITE_TRUE : null;
  }
  if (args.position !== undefined) {
    updates.position = Int.orThrow(args.position);
  }

  // Look up parent taskId + current title for activity log
  let parentTaskId: string | null = null;
  let itemTitle: string | null = null;
  try {
    const itemQuery = evolu.createQuery((db: any) =>
      db.selectFrom("checklistItem")
        .select(["taskId", "title"])
        .where("id", "=", args.id as ChecklistItemId)
        .limit(1)
    );
    const rows = await evolu.loadQuery(itemQuery);
    if (rows && rows.length > 0) {
      parentTaskId = (rows[0] as any).taskId;
      itemTitle = (rows[0] as any).title;
    }
  } catch {
    // ignore — log without taskId
  }

  const waiter = createMutationWaiter();
  assertMutation("updateChecklistItem", evolu.update("checklistItem", updates as any, { onSuccess: waiter.onSuccess, onError: waiter.onError }));

  if (args.isChecked !== undefined) {
    logActivity(evolu, {
      taskId: parentTaskId,
      action: args.isChecked ? "checked" : "unchecked",
      entityType: "checklistItem",
      newValue: itemTitle,
    });
  }

  await waiter.waitForSync();

  return {
    success: true,
    message: `Checklist item updated successfully`,
  };
}

async function deleteChecklistItem(evolu: EvoluInstance, args: { id: string }) {
  // An unknown id used to be reported as deleted, and v8's update() would
  // have inserted a phantom row under it that syncs to every device. The
  // shared twins got this guard in TODO-434; the personal ones did not, and
  // the test only looked at names starting with deleteShared. (TODO-523)
  await assertRowExists(evolu, "checklistItem", args.id, "Checklist item");

  const waiter = createMutationWaiter();
  assertMutation("deleteChecklistItem",
    evolu.update("checklistItem", {
      id: args.id as ChecklistItemId,
      isDeleted: SQLITE_TRUE,
    } as any, { onSuccess: waiter.onSuccess, onError: waiter.onError })
  );

  await waiter.waitForSync();

  return {
    success: true,
    message: "Checklist item deleted successfully",
  };
}
