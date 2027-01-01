import { describe, expect, it } from "vitest";
import { planDeletionOf, wasDeletedWithTask } from "./taskCascade.js";

describe("wasDeletedWithTask", () => {
  const task = "2026-12-31T10:00:00.000Z";

  it("tells what left with the task from what was deleted on its own", () => {
    expect(wasDeletedWithTask("2026-12-31T09:59:59.900Z", task)).toBe(true);
    expect(wasDeletedWithTask("2026-12-31T09:59:00.000Z", task)).toBe(false);
  });

  it("restores when it cannot tell, a lost row being the worse mistake", () => {
    expect(wasDeletedWithTask(null, task)).toBe(true);
    expect(wasDeletedWithTask("2026-12-31T09:00:00.000Z", null)).toBe(true);
    expect(wasDeletedWithTask("nonsense", task)).toBe(true);
  });
});

describe("planDeletionOf", () => {
  const live = [
    { id: "root", title: "A-1", parentTaskId: null },
    { id: "child", title: "A-2", parentTaskId: "root" },
    { id: "grandchild", title: "A-3", parentTaskId: "child" },
    { id: "other", title: "A-4", parentTaskId: null },
  ];

  it("refuses a parent without a choice and names the sub-tasks", () => {
    expect(() => planDeletionOf(live, ["root"])).toThrow(/1 sub-task.*A-2/);
    expect(() => planDeletionOf(live, ["other", "child"])).toThrow(/A-3/);
  });

  it("asks nothing when no sub-task is left behind", () => {
    expect(planDeletionOf(live, ["other"])).toEqual({ order: ["other"], detach: [] });
    expect(planDeletionOf(live, ["root", "child", "grandchild"])).toEqual({ order: ["grandchild", "child", "root"], detach: [] });
  });

  it("takes the whole subtree along, or lets only the direct sub-tasks go", () => {
    expect(planDeletionOf(live, ["root"], "delete")).toEqual({ order: ["grandchild", "child", "root"], detach: [] });
    expect(planDeletionOf(live, ["root"], "detach")).toEqual({ order: ["root"], detach: ["child"] });
  });

  it("keeps an id it does not know, so the tool can report it, and survives a cycle", () => {
    expect(planDeletionOf(live, ["nobody"]).order).toEqual(["nobody"]);
    const cycle = [
      { id: "x", title: "X", parentTaskId: "y" },
      { id: "y", title: "Y", parentTaskId: "x" },
    ];
    expect(planDeletionOf(cycle, ["x"], "delete").order.sort()).toEqual(["x", "y"]);
  });
});
