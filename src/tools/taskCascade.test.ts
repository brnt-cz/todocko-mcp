import { describe, expect, it } from "vitest";
import { wasDeletedWithTask } from "./taskCascade.js";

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
