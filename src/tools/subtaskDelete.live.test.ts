import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startLiveEvolu, type LiveEnv } from "../testing/liveEvolu.js";

/**
 * Deleting a parent, over two live instances. (TODO-112)
 *
 * Its sub-tasks used to stay behind, pointing at a task in the bin. The board
 * hides sub-tasks by default, so they were gone from sight without anybody
 * having deleted them.
 */

let env: LiveEnv;
let projectId: string;
let shared: { ownerId: string; projectId: string };

beforeAll(async () => {
  env = await startLiveEvolu();
  projectId = (await env.call("td_create_project", { name: "Mine", code: "MIN" })).projectId;
  shared = await env.createSharedProject("Shared", "SHR");
}, 60_000);
afterAll(() => env?.close());

const sides = [
  {
    name: "personal",
    tool: (action: string) => `td_${action}_task`,
    bulk: "td_bulk_delete_tasks",
    args: () => ({}),
    project: () => projectId,
    live: () => env.personalRows("task", ["id", "parentTaskId"]),
  },
  {
    name: "shared",
    tool: (action: string) => `td_${action}_shared_task`,
    bulk: "td_bulk_delete_shared_tasks",
    args: () => ({ sharedOwnerId: shared.ownerId }),
    project: () => shared.projectId,
    live: () => env.sharedRows(shared.ownerId, "task", ["id", "parentTaskId"]),
  },
];

describe.each(sides)("$name tasks", (side) => {
  const family = async () => {
    const create = async (more: Record<string, unknown>) =>
      (await env.call(side.tool("create"), { ...side.args(), projectId: side.project(), ...more })).taskId as string;
    const parent = await create({ name: "parent" });
    return { parent, child: await create({ name: "child", parentTaskId: parent }) };
  };
  const find = async (id: string) => (await side.live()).find((t) => t.id === id);

  it("refuses to leave sub-tasks behind, whichever tool is used", async () => {
    const { parent, child } = await family();
    await expect(env.call(side.tool("delete"), { ...side.args(), id: parent })).rejects.toThrow(/1 sub-task/);
    await expect(env.call(side.bulk, { ...side.args(), taskIds: [parent] })).rejects.toThrow(/1 sub-task/);
    await expect(env.call(side.tool("update"), { ...side.args(), id: parent, isDeleted: true })).rejects.toThrow(/1 sub-task/);
    expect(await find(parent)).toBeTruthy();
    expect(await find(child)).toMatchObject({ parentTaskId: parent });
  }, 60_000);

  it("deletes them along, or keeps them on their own", async () => {
    const gone = await family();
    expect(await env.call(side.tool("delete"), { ...side.args(), id: gone.parent, subtasks: "delete" })).toMatchObject({ deletedSubtasks: 1 });
    expect(await find(gone.parent)).toBeUndefined();
    expect(await find(gone.child)).toBeUndefined();

    const kept = await family();
    expect(await env.call(side.tool("delete"), { ...side.args(), id: kept.parent, subtasks: "detach" })).toMatchObject({ detachedSubtasks: 1 });
    expect(await find(kept.parent)).toBeUndefined();
    expect(await find(kept.child)).toMatchObject({ parentTaskId: null });
  }, 60_000);

  it("bulk delete asks only about sub-tasks outside the selection", async () => {
    const both = await family();
    await env.call(side.bulk, { ...side.args(), taskIds: [both.parent, both.child] });
    expect(await find(both.parent)).toBeUndefined();
    expect(await find(both.child)).toBeUndefined();

    const kept = await family();
    expect(await env.call(side.bulk, { ...side.args(), taskIds: [kept.parent], subtasks: "detach" })).toMatchObject({ detachedSubtasks: 1 });
    expect(await find(kept.parent)).toBeUndefined();
    expect(await find(kept.child)).toMatchObject({ parentTaskId: null });
  }, 60_000);
});

describe("what the shared tools return", () => {
  it("names the parent and the sprint of a task and adds up the worklogs", async () => {
    const at = { sharedOwnerId: shared.ownerId };
    const parent = (await env.call("td_create_shared_task", { ...at, projectId: shared.projectId, name: "p" })).taskId;
    const child = (await env.call("td_create_shared_task", { ...at, projectId: shared.projectId, name: "c", parentTaskId: parent })).taskId;
    await env.call("td_add_shared_worklog", { ...at, taskId: child, durationMinutes: 50 });
    await env.call("td_add_shared_worklog", { ...at, taskId: child, durationMinutes: 25 });

    const { tasks } = await env.call("td_list_shared_tasks", at);
    expect(tasks.find((t: any) => t.id === child)).toMatchObject({ parentTaskId: parent, sprintNumber: null });
    expect(await env.call("td_list_shared_worklogs", { ...at, taskId: child })).toMatchObject({ totalMinutes: 75, totalFormatted: "1h 15m" });
    expect((await env.call("td_list_shared_projects", {})).projects[0]).toHaveProperty("isHiddenFromFilters");
    await expect(
      env.call("td_create_shared_task_link", { ...at, sourceTaskId: parent, targetTaskId: child, linkType: "related" }),
    ).rejects.toThrow(/linkType/);
  }, 60_000);

  it("stores a file name without path parts", async () => {
    const id = (await env.call("td_create_task", { projectId, name: "file" })).taskId;
    await env.call("td_upload_attachment", { taskId: id, content: "YQ==", filename: "../dir/a.txt" });
    expect((await env.call("td_list_attachments", { taskId: id })).attachments[0].filename).toBe("dira.txt");
  }, 60_000);

  it("moves a file whose name was stored raw by an older version", async () => {
    const id = (await env.call("td_create_task", { projectId, name: "old file" })).taskId;
    await env.call("td_upload_attachment", { taskId: id, content: "YQ==", filename: "a.txt" });
    const { attachments } = await env.call("td_list_attachments", { taskId: id });
    env.evolu.getEvolu()!.update("attachment", { id: attachments[0].id, filename: "a..b.txt" } as any);
    const moved = await env.call("td_move_task", { taskId: id, targetProjectId: shared.projectId, targetSharedOwnerId: shared.ownerId });
    expect(moved).toMatchObject({ success: true });
    const files = await env.sharedRows(shared.ownerId, "attachment", ["filename", "taskId"]);
    expect(files.filter((f) => f.taskId === moved.newTaskId).map((f) => f.filename)).toEqual(["ab.txt"]);
  }, 60_000);
});
