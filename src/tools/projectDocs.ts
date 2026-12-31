import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { NonEmptyTrimmedString100, String as EvoluString, Int } from "@evolu/common";
import {
  SQLITE_TRUE,
  type ProjectId,
  type LocalProjectNoteId,
  type ProjectNoteId,
  type EvoluInstance,
  getProjectEvolu,
  useSharedOwner,
  stopUsingSharedOwner,
  getAppOwnerId,
} from "../evolu.js";
import { createMutationWaiter, assertMutation, assertRowExists, RichTextString, assertMaxLength, MAX_RICH_TEXT_LENGTH, contentField } from "./helpers.js";
import { resolveSharedOwner, OWNER_SECRET_DESCRIPTION } from "./sharedAccess.js";

export const projectDocTools: Tool[] = [
  // Local project docs (not synced)
  {
    name: "td_list_project_docs",
    description:
      "List local project document pages (not synced to shared projects). Returns an index: title, " +
      "hierarchy and contentLength, not the text. Read one page with td_get_project_doc.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Filter by project ID" },
        includeContent: {
          type: "boolean",
          description:
            "Return the full content of every page as well (default false). One real project answers " +
            "this with about 180 000 characters, so ask for it only when every page is genuinely needed.",
        },
      },
    },
  },
  {
    name: "td_get_project_doc",
    description: "Read one local project document page, with its full content",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Document page ID (required)" },
      },
      required: ["id"],
    },
  },
  {
    name: "td_create_project_doc",
    description: "Create a local project document page",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID (required)" },
        title: { type: "string", description: "Document page title (required)" },
        content: { type: "string", description: "Document content (HTML)" },
        parentDocId: { type: "string", description: "Parent document ID for hierarchy (null for root pages)" },
      },
      required: ["projectId", "title"],
    },
  },
  {
    name: "td_update_project_doc",
    description: "Update a local project document page",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Document page ID (required)" },
        title: { type: "string" },
        content: { type: "string" },
        position: { type: "number" },
        parentDocId: { type: "string", description: "Parent document ID (null to make root page)" },
      },
      required: ["id"],
    },
  },
  {
    name: "td_delete_project_doc",
    description: "Delete a local project document page (soft delete)",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Document page ID (required)" },
      },
      required: ["id"],
    },
  },
  // Shared project docs
  {
    name: "td_list_shared_project_docs",
    description:
      "List document pages from a shared project. Returns an index: title, hierarchy and " +
      "contentLength, not the text. Read one page with td_get_shared_project_doc.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        projectId: { type: "string", description: "Filter by project ID" },
        includeContent: {
          type: "boolean",
          description: "Return the full content of every page as well (default false).",
        },
      },
      required: ["sharedOwnerId"],
    },
  },
  {
    name: "td_get_shared_project_doc",
    description: "Read one document page from a shared project, with its full content",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Document page ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_create_shared_project_doc",
    description: "Create a document page in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        projectId: { type: "string", description: "Project ID (required)" },
        title: { type: "string", description: "Document page title (required)" },
        content: { type: "string", description: "Document content (HTML)" },
        parentDocId: { type: "string", description: "Parent document ID for hierarchy (null for root pages)" },
      },
      required: ["sharedOwnerId", "projectId", "title"],
    },
  },
  {
    name: "td_update_shared_project_doc",
    description: "Update a document page in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Document page ID (required)" },
        title: { type: "string" },
        content: { type: "string" },
        position: { type: "number" },
        parentDocId: { type: "string", description: "Parent document ID (null to make root page)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_delete_shared_project_doc",
    description: "Delete a document page in a shared project (soft delete)",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Document page ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
];

export async function handleProjectDocTool(
  name: string,
  args: Record<string, unknown>,
  evolu: EvoluInstance
): Promise<unknown> {
  switch (name) {
    case "td_list_project_docs":
      return listProjectDocs(evolu, args as { projectId?: string; includeContent?: boolean });
    case "td_get_project_doc":
      return getProjectDoc(evolu, args as { id: string });
    case "td_create_project_doc":
      return createProjectDoc(evolu, args as { projectId: string; title: string; content?: string; parentDocId?: string });
    case "td_update_project_doc":
      return updateProjectDoc(evolu, args as { id: string; title?: string; content?: string; position?: number; parentDocId?: string });
    case "td_delete_project_doc":
      return deleteProjectDoc(evolu, args as { id: string });
    case "td_list_shared_project_docs":
      return listSharedProjectDocs(args as { sharedOwnerId: string; ownerSecret?: string; projectId?: string; includeContent?: boolean });
    case "td_get_shared_project_doc":
      return getSharedProjectDoc(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_create_shared_project_doc":
      return createSharedProjectDoc(args as { sharedOwnerId: string; ownerSecret?: string; projectId: string; title: string; content?: string; parentDocId?: string });
    case "td_update_shared_project_doc":
      return updateSharedProjectDoc(args as { sharedOwnerId: string; ownerSecret?: string; id: string; title?: string; content?: string; position?: number; parentDocId?: string });
    case "td_delete_shared_project_doc":
      return deleteSharedProjectDoc(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    default:
      return undefined;
  }
}

// --- Local project docs ---

async function listProjectDocs(evolu: EvoluInstance, args: { projectId?: string; includeContent?: boolean }) {
  const query = evolu.createQuery((db: any) => {
    let q = db
      .selectFrom("localProjectNote")
      .select(["id", "projectId", "title", "content", "position", "parentDocId"])
      .where("isDeleted", "is not", SQLITE_TRUE)
      .where("isDoc", "=", SQLITE_TRUE)
      .orderBy("position", "asc");
    if (args.projectId) {
      q = q.where("projectId", "=", args.projectId as ProjectId);
    }
    return q;
  });
  const result = await evolu.loadQuery(query);
  return {
    count: result.length,
    docs: result.map((n: any) => ({
      id: n.id, projectId: n.projectId, title: n.title,
      ...contentField(n.content, args.includeContent),
      position: n.position, parentDocId: n.parentDocId,
    })),
  };
}

async function getProjectDoc(evolu: EvoluInstance, args: { id: string }) {
  const query = evolu.createQuery((db: any) =>
    db.selectFrom("localProjectNote")
      .select(["id", "projectId", "title", "content", "position", "parentDocId"])
      .where("id", "=", args.id as LocalProjectNoteId)
      .where("isDeleted", "is not", SQLITE_TRUE)
      .limit(1)
  );
  const rows = await evolu.loadQuery(query);
  if (rows.length === 0) return { error: "Document page not found" };
  const n = rows[0] as any;
  return {
    id: n.id, projectId: n.projectId, title: n.title, content: n.content ?? null,
    position: n.position, parentDocId: n.parentDocId,
  };
}

async function createProjectDoc(
  evolu: EvoluInstance,
  args: { projectId: string; title: string; content?: string; parentDocId?: string }
) {
  // A text over the mutation limit makes Evolu raise in the middle of
  // saving, so it is refused here with a readable message. (TODO-112)
  assertMaxLength(args.content, MAX_RICH_TEXT_LENGTH, "content");
  const posQuery = evolu.createQuery((db: any) =>
    db.selectFrom("localProjectNote").select(["position"])
      .where("projectId", "=", args.projectId as ProjectId)
      .where("isDeleted", "is not", SQLITE_TRUE)
      .where("isDoc", "=", SQLITE_TRUE)
      .orderBy("position", "desc").limit(1)
  );
  const posResult = await evolu.loadQuery(posQuery);
  const maxPos = posResult.length > 0 ? ((posResult[0] as any).position || 0) : 0;

  const waiter = createMutationWaiter();
  const result = evolu.insert("localProjectNote", {
    projectId: args.projectId as ProjectId,
    title: NonEmptyTrimmedString100.orThrow(args.title),
    content: args.content ? RichTextString.orThrow(args.content) : null,
    position: Int.orThrow(maxPos + 1),
    isDoc: SQLITE_TRUE,
    parentDocId: args.parentDocId ? EvoluString.orThrow(args.parentDocId) : null,
  }, { onSuccess: waiter.onSuccess, onError: waiter.onError });

  await waiter.waitForSync();

  return { success: true, docId: result.id, message: `Document page created` };
}

async function updateProjectDoc(
  evolu: EvoluInstance,
  args: { id: string; title?: string; content?: string; position?: number; parentDocId?: string }
) {
  // A text over the mutation limit makes Evolu raise in the middle of
  // saving, so it is refused here with a readable message. (TODO-112)
  assertMaxLength(args.content, MAX_RICH_TEXT_LENGTH, "content");
  // An id nobody has is not an error for Evolu, it is an insert. (TODO-292)
  await assertRowExists(evolu, "localProjectNote", args.id, "Document");

  const updates: Record<string, unknown> = { id: args.id as LocalProjectNoteId };
  if (args.title !== undefined) updates.title = NonEmptyTrimmedString100.orThrow(args.title);
  if (args.content !== undefined) updates.content = args.content ? RichTextString.orThrow(args.content) : null;
  if (args.position !== undefined) updates.position = Int.orThrow(args.position);
  if (args.parentDocId !== undefined) updates.parentDocId = args.parentDocId ? EvoluString.orThrow(args.parentDocId) : null;

  const waiter = createMutationWaiter();
  assertMutation("updateProjectDoc", evolu.update("localProjectNote", updates as any, { onSuccess: waiter.onSuccess, onError: waiter.onError }));
  await waiter.waitForSync();

  return { success: true, message: `Document page updated` };
}

async function deleteProjectDoc(evolu: EvoluInstance, args: { id: string }) {
  // An unknown id used to be reported as deleted, and v8's update() would
  // have inserted a phantom row under it that syncs to every device. The
  // shared twins got this guard in TODO-434; the personal ones did not, and
  // the test only looked at names starting with deleteShared. (TODO-523)
  await assertRowExists(evolu, "localProjectNote", args.id, "Document");

  const waiter = createMutationWaiter();
  assertMutation("deleteProjectDoc", evolu.update("localProjectNote", { id: args.id as LocalProjectNoteId, isDeleted: SQLITE_TRUE } as any, { onSuccess: waiter.onSuccess, onError: waiter.onError }));
  await waiter.waitForSync();
  return { success: true, message: "Document page deleted" };
}

// --- Shared project docs ---

async function listSharedProjectDocs(args: { sharedOwnerId: string; ownerSecret?: string; projectId?: string; includeContent?: boolean }) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }
  const owner = await resolveSharedOwner(args, "read");
  useSharedOwner(owner);
  try {
    const query = projectEvolu.createQuery((db: any) => {
      let q = db
        .selectFrom("projectNote")
        .select(["id", "ownerId", "projectId", "title", "content", "createdBy", "position", "parentDocId"])
        .where("isDeleted", "is not", SQLITE_TRUE)
        // Scope to this owner in SQL. One instance holds every shared
        // owner's rows, so a JS-side filter is correct only for as long as
        // nothing limits or aggregates first — which is exactly how
        // td_list_shared_tasks came to report zero for a project with 26
        // tasks. (TODO-264)
        .where("ownerId", "=", owner.id as string)
        .where("isDoc", "=", SQLITE_TRUE)
        .orderBy("position", "asc");
      if (args.projectId) {
        q = q.where("projectId", "=", args.projectId as ProjectId);
      }
      return q;
    });
    const result = await projectEvolu.loadQuery(query);
    const actualOwnerId = owner.id as string;
    const filtered = result.filter((n: any) => (n.ownerId as string | undefined) === actualOwnerId);
    return {
      count: filtered.length,
      docs: filtered.map((n: any) => ({
        id: n.id, projectId: n.projectId, title: n.title,
        ...contentField(n.content, args.includeContent),
        createdBy: n.createdBy, position: n.position, parentDocId: n.parentDocId,
      })),
    };
  } finally {
    stopUsingSharedOwner(owner);
  }
}

async function getSharedProjectDoc(args: { sharedOwnerId: string; ownerSecret?: string; id: string }) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }
  const owner = await resolveSharedOwner(args, "read");
  useSharedOwner(owner);
  try {
    const query = projectEvolu.createQuery((db: any) =>
      db.selectFrom("projectNote")
        .select(["id", "ownerId", "projectId", "title", "content", "createdBy", "position", "parentDocId"])
        .where("id", "=", args.id as ProjectNoteId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "=", owner.id as string)
        .limit(1)
    );
    const rows = ((await projectEvolu.loadQuery(query)) as any[])
      .filter((n) => (n.ownerId as string | undefined) === (owner.id as string));
    if (rows.length === 0) return { error: "Document page not found" };
    const n = rows[0];
    return {
      id: n.id, projectId: n.projectId, title: n.title, content: n.content ?? null,
      createdBy: n.createdBy, position: n.position, parentDocId: n.parentDocId,
    };
  } finally {
    stopUsingSharedOwner(owner);
  }
}

async function createSharedProjectDoc(
  args: { sharedOwnerId: string; ownerSecret?: string; projectId: string; title: string; content?: string; parentDocId?: string }
) {
  // A text over the mutation limit makes Evolu raise in the middle of
  // saving, so it is refused here with a readable message. (TODO-112)
  assertMaxLength(args.content, MAX_RICH_TEXT_LENGTH, "content");
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }
  const owner = await resolveSharedOwner(args, "write");
  useSharedOwner(owner);
  try {
    const posQuery = projectEvolu.createQuery((db: any) =>
      db.selectFrom("projectNote").select(["position"])
        .where("projectId", "=", args.projectId as ProjectId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("isDoc", "=", SQLITE_TRUE)
        // Same trap as the shared task listing: `limit(1)` runs in SQLite, so
        // without this the next position is derived from some other owner's
        // highest one and shared positions collide or jump.
        .where("ownerId", "=", owner.id as string)
        .orderBy("position", "desc").limit(1)
    );
    const posResult = await projectEvolu.loadQuery(posQuery);
    const maxPos = posResult.length > 0 ? ((posResult[0] as any).position || 0) : 0;

    const waiter = createMutationWaiter();
    const result = projectEvolu.insert("projectNote", {
      projectId: args.projectId as ProjectId,
      title: NonEmptyTrimmedString100.orThrow(args.title),
      content: args.content ? RichTextString.orThrow(args.content) : null,
      // The author, not null: MCP knows who it is and writes it everywhere
      // else (sharedAccess.ts:141 logs actorId the same way). A note written
      // through an agent used to show up with no author while everything
      // around it had one, and ownerIdentityRepair cannot mend a null.
      // (TODO-524)
      createdBy: getAppOwnerId(),
      position: Int.orThrow(maxPos + 1),
      isDoc: SQLITE_TRUE,
      parentDocId: args.parentDocId ? EvoluString.orThrow(args.parentDocId) : null,
    }, { owner: owner, onSuccess: waiter.onSuccess, onError: waiter.onError });

    await waiter.waitForSync();

    return { success: true, docId: result.id, message: "Shared document page created" };
  } finally {
    stopUsingSharedOwner(owner);
  }
}

async function updateSharedProjectDoc(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string; title?: string; content?: string; position?: number; parentDocId?: string }
) {
  // A text over the mutation limit makes Evolu raise in the middle of
  // saving, so it is refused here with a readable message. (TODO-112)
  assertMaxLength(args.content, MAX_RICH_TEXT_LENGTH, "content");
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }
  const owner = await resolveSharedOwner(args, "write");
  useSharedOwner(owner);
  try {
    // Scoped by owner, and checked before the write. v8's update() writes with
    // `on conflict do update`, so an id from another project would not fail, it
    // would insert a new row into this one. Same guard as updateSharedTask.
    // (TODO-299, TODO-292)
    await assertRowExists(projectEvolu, "projectNote", args.id, "Document page", owner.id as string);
    const updates: Record<string, unknown> = { id: args.id as ProjectNoteId };
    if (args.title !== undefined) updates.title = NonEmptyTrimmedString100.orThrow(args.title);
    if (args.content !== undefined) updates.content = args.content ? RichTextString.orThrow(args.content) : null;
    if (args.position !== undefined) updates.position = Int.orThrow(args.position);
    if (args.parentDocId !== undefined) updates.parentDocId = args.parentDocId ? EvoluString.orThrow(args.parentDocId) : null;

    // `{ ownerId }` is what puts the row in the shared project's partition.
    // Without it the write lands under the shared instance's own throwaway
    // owner, which no relay subscription covers and every list query filters
    // out: the tool answered `success` and the note was gone. Measured on two
    // notes written into a shared project, both found under owner
    // iXO1duq-onrYm9n19nT-eA instead of the project's. Every write in
    // shared.ts already passes it. (TODO-299)
    const waiter = createMutationWaiter();
    projectEvolu.update("projectNote", updates as any, { owner: owner, onSuccess: waiter.onSuccess, onError: waiter.onError });
    await waiter.waitForSync();

    return { success: true, message: "Shared document page updated" };
  } finally {
    stopUsingSharedOwner(owner);
  }
}

async function deleteSharedProjectDoc(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }
  const owner = await resolveSharedOwner(args, "write");
  useSharedOwner(owner);
  try {
    // Scoped by owner, and checked before the write. v8's update() writes with
    // `on conflict do update`, so an id from another project would not fail, it
    // would insert a new row into this one. Same guard as updateSharedTask.
    // (TODO-299, TODO-292)
    await assertRowExists(projectEvolu, "projectNote", args.id, "Document page", owner.id as string);
    const waiter = createMutationWaiter();
    projectEvolu.update("projectNote", { id: args.id as ProjectNoteId, isDeleted: SQLITE_TRUE } as any, { owner: owner, onSuccess: waiter.onSuccess, onError: waiter.onError });
    await waiter.waitForSync();
    return { success: true, message: "Shared document page deleted" };
  } finally {
    stopUsingSharedOwner(owner);
  }
}
