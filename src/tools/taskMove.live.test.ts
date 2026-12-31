import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startLiveEvolu, type LiveEnv } from "../testing/liveEvolu.js";

/**
 * `td_move_task` run for real, over two Evolu instances and a relay. (TODO-553)
 *
 * The move passed its source-level guard from the day it was written and had
 * never moved a task: between instances it always failed and left a copy in
 * the target, within one it reported success and changed nothing.
 */

let env: LiveEnv;
let from: string;
let to: string;
let shared: { ownerId: string; projectId: string };

beforeAll(async () => {
  env = await startLiveEvolu();
  from = (await env.call("td_create_project", { name: "From", code: "FRM" })).projectId;
  to = (await env.call("td_create_project", { name: "To", code: "TOP" })).projectId;
  shared = await env.createSharedProject("Shared", "SHR");
}, 60_000);
afterAll(() => env?.close());
beforeEach(() => {
  env.setTier({ tier: "pro" });
  env.setOnline(true);
});

const newTask = async (args: Record<string, unknown>) =>
  (await env.call("td_create_task", { projectId: from, ...args })).taskId as string;
const base64 = (text: string) => Buffer.from(text).toString("base64");
const personalTask = async (id: string) =>
  (await env.personalRows("task", ["id", "title", "projectId", "parentTaskId"])).find((t) => t.id === id);
const sharedTasks = () => env.sharedRows(shared.ownerId, "task", [
  "id", "title", "name", "description", "projectId", "parentTaskId", "isBlocked", "blockedReason", "recurrenceDay", "originalCreatedAt",
]);
const toShared = (taskId: string) =>
  env.call("td_move_task", { taskId, targetProjectId: shared.projectId, targetSharedOwnerId: shared.ownerId });

describe("within one instance", () => {
  it("really changes the project, takes the subtasks along and gives them its codes", async () => {
    const root = await newTask({ name: "root" });
    const child = await newTask({ name: "child", parentTaskId: root });

    const moved = await env.call("td_move_task", { taskId: root, targetProjectId: to });

    expect(moved).toMatchObject({ success: true, newTaskId: root, movedTasks: 2, taskCode: "TOP-1" });
    expect(await personalTask(root)).toMatchObject({ projectId: to, title: "TOP-1" });
    expect(await personalTask(child)).toMatchObject({ projectId: to, title: "TOP-2", parentTaskId: root });
  }, 30_000);

  it("refuses a project that does not exist and one that is shared", async () => {
    const id = await newTask({ name: "stays" });
    await expect(env.call("td_move_task", { taskId: id, targetProjectId: shared.ownerId })).rejects.toThrow(/Project not found/);
    await expect(env.call("td_move_task", { taskId: id, targetProjectId: shared.projectId })).rejects.toThrow(/shared/i);
    expect(await personalTask(id)).toMatchObject({ projectId: from });
  }, 30_000);
});

describe("between instances", () => {
  it("carries everything there and back, and only then deletes the source", async () => {
    // Over one chunk, so the content is put together from several rows.
    const big = base64("todocko ".repeat(62_000));
    const root = await newTask({
      name: "root", isBlocked: true, blockedReason: "waiting for Eva",
      recurrenceType: "monthly", recurrenceDay: "0",
    });
    const child = await newTask({ name: "child", parentTaskId: root });
    // The app stores the editor's HTML as it is, the tools want it trimmed.
    env.evolu.getEvolu()!.update("task", { id: root, description: "<p>text</p>\n" } as any);
    const outside = await newTask({ name: "outside" });
    for (let i = 0; i < 2; i++) await env.call("td_add_worklog", { taskId: root, durationMinutes: 30, description: "same", loggedAt: "2026-12-01" });
    await env.call("td_create_task_comment", { taskId: child, content: "<p>hello</p>" });
    await env.call("td_create_checklist_item", { taskId: root, title: "done", isChecked: true });
    await env.call("td_upload_attachment", { taskId: root, content: big, filename: "big.txt" });
    const tag = await env.call("td_create_tag", { name: "bug", color: "#ff0000", projectId: from });
    await env.call("td_add_tag_to_task", { taskId: root, tagId: tag.tagId });
    await env.call("td_create_task_link", { sourceTaskId: root, targetTaskId: child, linkType: "mention" });
    await env.call("td_create_task_link", { sourceTaskId: outside, targetTaskId: root });
    const created = (await env.personalRows("task", ["id", "createdAt"])).find((t) => t.id === root).createdAt;

    const there = await toShared(root);

    expect(there).toMatchObject({
      success: true, movedTasks: 2, movedWorklogs: 2, movedComments: 1, movedChecklistItems: 1,
      movedAttachments: 1, movedTags: 1, movedLinks: 1,
    });
    expect(there.note).toContain("1 task link(s)");
    expect(await personalTask(root)).toBeUndefined();
    expect(await personalTask(child)).toBeUndefined();
    const copies = await sharedTasks();
    expect(copies).toHaveLength(2);
    expect(copies.find((t) => t.name === "root")).toMatchObject({
      id: there.newTaskId, description: "<p>text</p>", isBlocked: 1, blockedReason: "waiting for Eva",
      recurrenceDay: 0, originalCreatedAt: created,
    });
    expect(copies.find((t) => t.name === "child").parentTaskId).toBe(there.newTaskId);

    const back = await env.call("td_move_task", {
      taskId: there.newTaskId, sourceSharedOwnerId: shared.ownerId, targetProjectId: to,
    });

    expect(back).toMatchObject({
      success: true, movedTasks: 2, movedWorklogs: 2, movedComments: 1, movedChecklistItems: 1,
      movedAttachments: 1, movedTags: 1, movedLinks: 1,
    });
    expect(await sharedTasks()).toEqual([]);
    const taskId = back.newTaskId;
    expect((await env.call("td_list_task_tags", { taskId })).tags).toMatchObject([{ name: "bug" }]);
    expect((await env.call("td_list_task_links", { taskId })).outgoing).toMatchObject([{ linkType: "mention" }]);
    expect((await env.call("td_list_worklogs", { taskId })).totalMinutes).toBe(60);
    expect((await env.call("td_list_checklist_items", { taskId })).items).toMatchObject([{ title: "done", isChecked: true }]);
    const { attachments } = await env.call("td_list_attachments", { taskId });
    expect((await env.call("td_download_attachment", { id: attachments[0].id })).data).toBe(big);
  }, 120_000);

  it("leaves everything alone when an attachment cannot be read", async () => {
    const id = await newTask({ name: "unreadable" });
    // A header whose chunks have not synced, as after an upload elsewhere.
    env.evolu.getEvolu()!.insert("attachment", { taskId: id, filename: "late.pdf", mimeType: "application/pdf", size: 10, data: null, contentShard: null } as any);

    await expect(toShared(id)).rejects.toThrow(/nothing was changed.*late\.pdf/);

    expect(await personalTask(id)).toBeDefined();
    expect(await sharedTasks()).toEqual([]);
  }, 60_000);

  it("removes the copy again when the target refuses a part of it", async () => {
    const id = await newTask({ name: "too big for free" });
    await env.call("td_upload_attachment", { taskId: id, content: base64("x".repeat(200_000)), filename: "big.txt" });
    env.setTier({ tier: "free" });

    await expect(toShared(id)).rejects.toThrow(/nothing was deleted.*1 task\(s\) created in the target were removed again/s);

    expect(await personalTask(id)).toBeDefined();
    expect((await env.call("td_list_attachments", { taskId: id })).count).toBe(1);
    expect(await sharedTasks()).toEqual([]);
  }, 60_000);

  it("keeps the source when it changes while being copied, and a second call makes no second copy", async () => {
    const id = await newTask({ name: "busy" });
    await env.call("td_add_worklog", { taskId: id, durationMinutes: 5 });
    const move = toShared(id);
    move.catch(() => {});
    // The copy exists by then and its worklog is being written.
    while ((await sharedTasks()).length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    env.evolu.getEvolu()!.insert("worklog", { taskId: id, durationMinutes: 7, loggedAt: "2026-12-31" } as any);
    await expect(move).rejects.toThrow(/changed while it was being copied/);
    expect(await personalTask(id)).toBeDefined();
    expect(await sharedTasks()).toEqual([]);

    const [first, second] = await Promise.allSettled([toShared(id), toShared(id)]);
    expect(first).toMatchObject({ status: "fulfilled", value: { movedWorklogs: 2 } });
    expect(second.status).toBe("rejected");
    expect(await sharedTasks()).toHaveLength(1);
  }, 120_000);

  it("refuses without the relay, when neither side can be known to be complete", async () => {
    const id = await newTask({ name: "offline" });
    env.setOnline(false);
    await expect(toShared(id)).rejects.toThrow(/nothing was changed.*not in sync with the relay/);
    expect(await personalTask(id)).toBeDefined();
  }, 60_000);
});
