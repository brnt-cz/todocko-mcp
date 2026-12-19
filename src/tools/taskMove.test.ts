import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { decideMove, assigneeAfterMove, crossesInstances, type TaskLocation } from "./taskMove.js";
import { findAppDb, appIsPresent } from "../appSchemaParse.ts";

const personal = (projectId: string | null): TaskLocation => ({ kind: "personal", projectId });
const shared = (
  sharedOwnerId: string,
  projectId: string,
  isOwner: boolean,
  permission: string,
): TaskLocation => ({ kind: "shared", sharedOwnerId, projectId, isOwner, permission });

describe("decideMove", () => {
  it("refuses a move to where the task already is", () => {
    expect(decideMove(personal("p1"), personal("p1"))).toEqual({ ok: false, reason: "same-project" });
    expect(decideMove(shared("o1", "p1", true, "admin"), shared("o1", "p1", true, "admin"))).toEqual({
      ok: false,
      reason: "same-project",
    });
  });

  it("lets the owner take a task out of their shared project", () => {
    const d = decideMove(shared("o1", "p1", true, "admin"), personal(null));
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.plan.crossesInstances).toBe(true);
  });

  it("refuses to take a task out of somebody else's project, even with write access", () => {
    expect(decideMove(shared("o1", "p1", false, "write"), personal(null))).toEqual({
      ok: false,
      reason: "source-not-owned",
    });
  });

  it("refuses a read-only target", () => {
    expect(decideMove(personal("p1"), shared("o1", "p2", false, "read"))).toEqual({
      ok: false,
      reason: "target-read-only",
    });
  });

  it("calls a move into somebody else's project one way, and warns about mentions", () => {
    const d = decideMove(personal("p1"), shared("o1", "p2", false, "write"));
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.plan).toEqual({ crossesInstances: true, oneWay: true, losses: ["mentions"] });
  });

  it("treats two shared projects of different owners as two stores", () => {
    expect(crossesInstances(shared("o1", "p1", true, "admin"), shared("o2", "p2", true, "admin"))).toBe(true);
    expect(crossesInstances(shared("o1", "p1", true, "admin"), shared("o1", "p2", true, "admin"))).toBe(false);
  });

  it("calls a move into your own shared project two way, and still warns about mentions (TODO-534)", () => {
    // The owner can take the task back out, so the confirmation must not
    // call it one way. Mentions are lost all the same: the shared schema has
    // no table for them.
    const d = decideMove(personal("p1"), shared("o1", "p2", true, "admin"));
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.plan).toEqual({ crossesInstances: true, oneWay: false, losses: ["mentions"] });
  });

  it("loses nothing inside one instance", () => {
    const d = decideMove(personal("p1"), personal("p2"));
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.plan).toEqual({ crossesInstances: false, oneWay: false, losses: [] });
  });
});

describe("assigneeAfterMove", () => {
  it("keeps the assignee inside one instance", () => {
    expect(assigneeAfterMove(personal("p1"), personal("p2"), "u1")).toBe("u1");
  });

  it("keeps it between shared projects when that person is a member of the target", () => {
    const from = shared("o1", "p1", true, "admin");
    const to = shared("o2", "p2", true, "admin");
    expect(assigneeAfterMove(from, to, "a1", { targetMemberIds: ["a1", "a2"] })).toBe("a1");
    expect(assigneeAfterMove(from, to, "a1", { targetMemberIds: ["a2"] })).toBeNull();
  });

  it("needs a translation when the naming system changes", () => {
    const to = shared("o1", "p2", true, "admin");
    expect(assigneeAfterMove(personal("p1"), to, "u1", { targetMemberIds: ["a1"] })).toBeNull();
    expect(assigneeAfterMove(personal("p1"), to, "u1", { translated: "a1", targetMemberIds: ["a1"] })).toBe("a1");
  });

  it("drops an empty assignee instead of inventing one", () => {
    expect(assigneeAfterMove(personal("p1"), personal("p2"), null)).toBeNull();
  });
});

/**
 * The port against the app it was ported from.
 *
 * Only where both checkouts exist; the rules above are checked everywhere.
 * This catches the app changing a rule without this copy following.
 *
 * It runs the app's own functions over every pair of locations and compares
 * the answers, instead of looking for a few lines of the app's source. A rule
 * can change without touching those lines, and a reformat can touch them
 * without changing a rule. The app's taskMove.ts imports only `canWrite` and
 * types, so it loads here without Evolu or Vue. (TODO-534)
 */
const LOCATIONS: TaskLocation[] = [
  personal(null),
  personal("p1"),
  personal("p2"),
  shared("o1", "p1", true, "admin"),
  shared("o1", "p2", true, "admin"),
  shared("o1", "p1", false, "write"),
  shared("o1", "p1", false, "read"),
  shared("o2", "p3", false, "admin"),
  shared("o2", "p3", false, "write"),
  shared("o2", "p3", false, "read"),
  shared("o2", "p3", true, "write"),
  shared("o2", "p3", false, ""),
];

const ASSIGNEE_CONTEXTS = [
  {},
  { translated: "a1" },
  { translated: null, targetMemberIds: ["a1"] },
  { translated: "a1", targetMemberIds: ["a1"] },
  { targetMemberIds: ["u1"] },
  { translated: "a2", targetMemberIds: ["a1"] },
];

describe.skipIf(!appIsPresent(findAppDb()))("the port still matches the app", () => {
  const appFile = resolve(findAppDb(), "taskMove.ts");

  it("finds the app's taskMove.ts", () => {
    expect(existsSync(appFile), "the app's taskMove.ts moved").toBe(true);
  });

  it("decides every move the same way as the app", async () => {
    const app = await import(pathToFileURL(appFile).href);
    for (const from of LOCATIONS) {
      for (const to of LOCATIONS) {
        expect(decideMove(from, to), `${JSON.stringify(from)} -> ${JSON.stringify(to)}`).toEqual(app.decideMove(from, to));
      }
    }
  });

  it("keeps or drops the assignee the same way as the app", async () => {
    const app = await import(pathToFileURL(appFile).href);
    for (const from of LOCATIONS) {
      for (const to of LOCATIONS) {
        for (const assignee of [null, undefined, "u1", "a1"]) {
          for (const context of ASSIGNEE_CONTEXTS) {
            expect(
              assigneeAfterMove(from, to, assignee, context),
              `${JSON.stringify(from)} -> ${JSON.stringify(to)}, ${assignee}, ${JSON.stringify(context)}`,
            ).toBe(app.assigneeAfterMove(from, to, assignee, context));
          }
        }
      }
    }
  });
});
