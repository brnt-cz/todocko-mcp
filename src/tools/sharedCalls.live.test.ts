import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startLiveEvolu, type LiveEnv } from "../testing/liveEvolu.js";

/** Parallel shared calls, the bin and the plan, over live instances. (TODO-563) */

// Written out: a static import of a tool would load `evolu.ts` before the test
// relay is known.
const TASK_CASCADE_TABLES = ["attachment", "worklog", "checklistItem", "taskComment", "taskTag"];
const TASK_CASCADE_LINK_TABLE = "taskLink";

let env: LiveEnv;
let personalProject: string;
let shared: { ownerId: string; projectId: string };

beforeAll(async () => {
  env = await startLiveEvolu();
  personalProject = (await env.call("td_create_project", { name: "Own", code: "OWN" })).projectId;
  shared = await env.createSharedProject("Shared", "SHR");
}, 60_000);
afterAll(() => env?.close());
beforeEach(() => env.setTier({ tier: "enterprise" }));

describe("two calls on one shared project", () => {
  it("the first to finish leaves the project open for the other, whose write reaches the relay", async () => {
    const { waitForOwnerSynced } = await import("../attachmentShards.js");
    const { resolveSharedOwner } = await import("./sharedAccess.js");
    const owner = await resolveSharedOwner({ sharedOwnerId: shared.ownerId }, "write");
    const synced = (ms: number) => waitForOwnerSynced(shared.ownerId, ms, env.evolu.getProjectSyncState());

    env.evolu.useSharedOwner(owner);
    env.evolu.useSharedOwner(owner);
    env.evolu.stopUsingSharedOwner(owner);
    env.evolu.getProjectEvolu()!.insert("projectNote", { projectId: shared.projectId, title: "late" } as any, { owner });
    expect(await synced(5000)).toBe(true);

    // The last one out does close it.
    env.evolu.stopUsingSharedOwner(owner);
    env.evolu.getProjectEvolu()!.insert("projectNote", { projectId: shared.projectId, title: "closed" } as any, { owner });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await synced(1000)).toBe(false);
  }, 20_000);
});

const place = {
  personal: {
    args: () => ({}),
    tool: (verb: string, noun: string) => `td_${verb}_${noun}`,
    project: () => personalProject,
    rows: (table: string, columns: string[]) => env.personalRows(table, columns),
    code: "OWN",
  },
  shared: {
    args: () => ({ sharedOwnerId: shared.ownerId }),
    tool: (verb: string, noun: string) => `td_${verb}_shared_${noun}`,
    project: () => shared.projectId,
    rows: (table: string, columns: string[]) => env.sharedRows(shared.ownerId, table, columns),
    code: "SHR",
  },
};

describe.each(["personal", "shared"] as const)("the bin, %s task", (kind) => {
  const { args, tool, project, rows, code } = place[kind];
  const run = (verb: string, noun: string, payload: Record<string, unknown>) => env.call(tool(verb, noun), { ...args(), ...payload });

  it.each(["delete", "isDeleted", "bulk"])("%s takes everything along, restoring brings it back under a new code", async (how) => {
    const { taskId } = await run("create", "task", { projectId: project(), name: how });
    const { taskId: other } = await run("create", "task", { projectId: project(), name: "other" });
    await run("add", "worklog", { taskId, durationMinutes: 45 });
    await run("create", "task_comment", { taskId, content: "<p>c</p>" });
    await run("create", "checklist_item", { taskId, title: "i" });
    await run("upload", "attachment", { taskId, content: Buffer.from("file").toString("base64"), filename: "a.txt" });
    const { tagId } = await run("create", "tag", { projectId: project(), name: `tag ${how}` });
    await run("add", "tag_to_task", { taskId, tagId });
    await run("create", "task_link", { sourceTaskId: other, targetTaskId: taskId });

    const children = async () => {
      const counts: Record<string, number> = {};
      for (const table of TASK_CASCADE_TABLES) {
        counts[table] = (await rows(table, ["taskId"])).filter((r) => r.taskId === taskId).length;
      }
      counts[TASK_CASCADE_LINK_TABLE] = (await rows(TASK_CASCADE_LINK_TABLE, ["targetTaskId"])).filter((r) => r.targetTaskId === taskId).length;
      return counts;
    };
    const all = (count: number) => Object.fromEntries([...TASK_CASCADE_TABLES, TASK_CASCADE_LINK_TABLE].map((t) => [t, count]));
    expect(await children()).toEqual(all(1));

    if (how === "delete") await run("delete", "task", { id: taskId });
    else if (how === "bulk") await run("bulk_delete", "tasks", { taskIds: [taskId] });
    else await run("update", "task", { id: taskId, isDeleted: true });

    expect(await children()).toEqual(all(0));
    const instance: any = kind === "personal" ? env.evolu.getEvolu() : env.evolu.getProjectEvolu();
    const [bin] = await instance.loadQuery(instance.createQuery((db: any) => db.selectFrom("task").select(["isDeleted", "deletedAt"]).where("id", "=", taskId)));
    expect(bin.isDeleted).toBe(1);
    expect(Date.now() - new Date(bin.deletedAt).getTime()).toBeLessThan(10_000);

    // Somebody takes the next code while the task is in the bin.
    await run("create", "task", { projectId: project(), name: "meanwhile" });
    const restored = await run("update", "task", { id: taskId, isDeleted: false });

    expect(await children()).toEqual(all(1));
    const tasks = await rows("task", ["id", "title", "deletedAt"]);
    const task = tasks.find((t) => t.id === taskId);
    expect(task).toMatchObject({ deletedAt: null, title: restored.taskCode });
    expect(task.title).toMatch(new RegExp(`^${code}-\\d+$`));
    expect(new Set(tasks.map((t) => t.title)).size).toBe(tasks.length);

    // Not a restore: a task that is not in the bin keeps its code.
    await run("update", "task", { id: taskId, isDeleted: false });
    expect((await rows("task", ["id", "title"])).find((t) => t.id === taskId).title).toBe(task.title);
  }, 60_000);
});

describe("the plan", () => {
  it("is asked on shared writes and on updates, and lets a feature be switched off", async () => {
    const own = (await env.call("td_create_task", { projectId: personalProject, name: "t", recurrenceType: "weekly" })).taskId;
    const id = (await env.call("td_create_shared_task", { sharedOwnerId: shared.ownerId, projectId: shared.projectId, name: "t" })).taskId;
    const inShared = { sharedOwnerId: shared.ownerId };
    env.setTier({ tier: "free" });

    const refused: [string, Record<string, unknown>][] = [
      ["td_create_shared_tag", { ...inShared, projectId: shared.projectId, name: "x" }],
      ["td_create_shared_deployment_stage", { ...inShared, projectId: shared.projectId, name: "x" }],
      ["td_create_shared_task", { ...inShared, projectId: shared.projectId, name: "x", recurrenceType: "daily" }],
      ["td_update_shared_task", { ...inShared, id, recurrenceType: "daily" }],
      ["td_bulk_update_shared_tasks", { ...inShared, taskIds: [id], priority: "low" }],
      ["td_bulk_delete_shared_tasks", { ...inShared, taskIds: [id] }],
      ["td_update_task", { id: own, recurrenceType: "daily" }],
    ];
    for (const [name, args] of refused) await expect(env.call(name, args), name).rejects.toThrow(/not available on the free plan/);

    await env.call("td_update_task", { id: own, recurrenceType: "none" });
    await env.call("td_update_shared_task", { ...inShared, id, name: "still editable" });
  }, 60_000);

  it("a relay answer that does not mention the plan is not the free plan", async () => {
    env.setTier({ effectiveQuotaMb: 50 });
    await env.call("td_create_shared_tag", { sharedOwnerId: shared.ownerId, projectId: shared.projectId, name: "unknown plan" });
    env.setTier({ tier: null });
    await expect(
      env.call("td_create_shared_tag", { sharedOwnerId: shared.ownerId, projectId: shared.projectId, name: "free plan" }),
    ).rejects.toThrow(/free plan/);
  }, 20_000);
});

describe.each(["personal", "shared"] as const)("values a tool does not store, %s (TODO-564)", (kind) => {
  const { args, tool, project, rows } = place[kind];
  const run = (verb: string, noun: string, payload: Record<string, unknown>) => env.call(tool(verb, noun), { ...args(), ...payload });

  it("no time below a minute, no stranger as the assignee, no loop of parents", async () => {
    const { taskId: parent } = await run("create", "task", { projectId: project(), name: "parent" });
    const { taskId: child } = await run("create", "task", { projectId: project(), name: "child", parentTaskId: parent });
    const { worklogId } = await run("add", "worklog", { taskId: parent, durationMinutes: 10 });
    const stranger = "AAAAAAAAAAAAAAAAAAAAAA";

    await expect(run("add", "worklog", { taskId: parent, durationMinutes: -30 })).rejects.toThrow(/above zero/);
    await expect(run("update", "worklog", { id: worklogId, durationMinutes: 0 })).rejects.toThrow(/above zero/);
    await expect(run("update", "task", { id: parent, assigneeId: stranger })).rejects.toThrow(/Assignee/);
    await expect(run("create", "task", { projectId: project(), name: "x", assigneeId: stranger })).rejects.toThrow(/Assignee/);
    await expect(run("bulk_update", "tasks", { taskIds: [parent], assigneeId: stranger })).rejects.toThrow(/Assignee/);
    await expect(run("update", "task", { id: parent, parentTaskId: parent })).rejects.toThrow(/own parent/);
    await expect(run("update", "task", { id: parent, parentTaskId: child })).rejects.toThrow(/is a subtask of/);
    await expect(run("update", "task", { id: child, parentTaskId: stranger })).rejects.toThrow(/Parent task not found/);

    const mine = (await rows("task", ["id", "assigneeId", "parentTaskId"])).filter((t) => [parent, child].includes(t.id));
    expect(mine.find((t) => t.id === parent)).toMatchObject({ assigneeId: null, parentTaskId: null });
    expect(mine.find((t) => t.id === child)).toMatchObject({ parentTaskId: parent });
    expect((await rows("worklog", ["taskId", "durationMinutes"])).filter((w) => w.taskId === parent)).toMatchObject([{ durationMinutes: 10 }]);

    // The people who may be assigned: a known user, or a member. An owner who
    // shares a project with nobody yet has no member row. (app TODO-490)
    const me = kind === "shared" ? env.evolu.getAppOwnerId() : (await env.call("td_create_user", { name: "Eva" })).userId;
    await run("update", "task", { id: child, assigneeId: me, parentTaskId: null });
    expect((await rows("task", ["id", "assigneeId", "parentTaskId"])).find((t) => t.id === child)).toMatchObject({ assigneeId: me, parentTaskId: null });
  }, 60_000);
});
