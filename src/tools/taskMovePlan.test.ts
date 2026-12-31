import { describe, it, expect } from "vitest";
import { subtreeInOrder, partitionLinks, describeLosses, missingFromCopy, type MoveLosses } from "./taskMovePlan.js";

/**
 * Co přesun odnese. (TODO-525)
 */

describe("subtreeInOrder", () => {
  const tasks = [
    { id: "root" },
    { id: "a", parentTaskId: "root" },
    { id: "b", parentTaskId: "root" },
    { id: "a1", parentTaskId: "a" },
    { id: "jiny", parentTaskId: null },
    { id: "cizi", parentTaskId: "jiny" },
  ];

  it("vrátí úkol i jeho potomky, rodiče napřed", () => {
    const order = subtreeInOrder(tasks, "root");
    expect(order).toEqual(["root", "a", "b", "a1"]);
    // Rodič je vždy dřív než dítě: v cíli se na jeho nové id ukazuje.
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("a1"));
  });

  it("cizí větev se nestěhuje", () => {
    expect(subtreeInOrder(tasks, "root")).not.toContain("cizi");
  });

  it("úkol bez potomků je sám", () => {
    expect(subtreeInOrder(tasks, "a1")).toEqual(["a1"]);
  });

  it("cyklus nezacyklí", () => {
    // CRDT takový stav připustí: dva úkoly si navzájem rodiči.
    const cyclic = [{ id: "x", parentTaskId: "y" }, { id: "y", parentTaskId: "x" }];
    expect(subtreeInOrder(cyclic, "x")).toEqual(["x", "y"]);
  });
});

describe("partitionLinks", () => {
  const links = [
    { id: "l1", sourceTaskId: "a", targetTaskId: "b", linkType: "blocks" },
    { id: "l2", sourceTaskId: "a", targetTaskId: "venku", linkType: "blocks" },
    { id: "l3", sourceTaskId: "venku", targetTaskId: "b", linkType: "blocks" },
    { id: "l4", sourceTaskId: "venku", targetTaskId: "jinde", linkType: "blocks" },
  ];

  it("přenese jen odkazy, jejichž oba konce se stěhují", () => {
    const { carried, dropped } = partitionLinks(links, ["a", "b"]);
    expect(carried.map((l) => l.id)).toEqual(["l1"]);
    // Odkaz ven se zahodí vědomě: v cíli by ukazoval na id, které tam není.
    expect(dropped.map((l) => l.id)).toEqual(["l2", "l3"]);
  });

  it("odkaz, který se stěhování netýká, se nepočítá ani jako ztráta", () => {
    const { carried, dropped } = partitionLinks(links, ["a", "b"]);
    expect([...carried, ...dropped].map((l) => l.id)).not.toContain("l4");
  });
});

describe("missingFromCopy (TODO-553)", () => {
  const empty = { fields: {}, worklogs: [], comments: [], checklist: [], attachments: [], tags: [] };
  const hour = { durationMinutes: 60, description: null, loggedAt: "2026-12-31" };

  it("is quiet when the copy has everything, in any order, and more", () => {
    const original = { ...empty, fields: { name: "a" }, tags: ["x", "y"] };
    expect(missingFromCopy(original, { ...original, tags: ["y", "z", "x"] })).toEqual([]);
  });

  it("counts two identical worklogs as two", () => {
    expect(missingFromCopy({ ...empty, worklogs: [hour, hour] }, { ...empty, worklogs: [hour] })).toEqual(["1 of 2 worklogs"]);
  });

  it("names a changed field and changed file content", () => {
    const file = { filename: "a.txt", mimeType: "text/plain", sha256: "1" };
    expect(
      missingFromCopy(
        { ...empty, fields: { isBlocked: true }, attachments: [file] },
        { ...empty, fields: { isBlocked: false }, attachments: [{ ...file, sha256: "2" }] },
      ),
    ).toEqual(["isBlocked", "1 of 1 attachments"]);
  });
});

describe("describeLosses", () => {
  const nothing: MoveLosses = {
    droppedLinks: 0, droppedEmptyAttachments: 0, droppedAssignees: 0, droppedAuthors: 0,
    droppedDeploymentStages: 0, droppedTags: [], detachedFromParent: false, mentionsNotCarried: false,
  };

  it("mlčí, když se nic neztratilo", () => {
    expect(describeLosses(nothing)).toBe("");
  });

  it("vyjmenuje, co nedojelo", () => {
    const text = describeLosses({
      droppedLinks: 2, droppedEmptyAttachments: 1, droppedAssignees: 1, droppedAuthors: 3,
      droppedDeploymentStages: 1, droppedTags: ["bug", "bug"], detachedFromParent: true, mentionsNotCarried: true,
    });
    expect(text).toContain("2 task link");
    expect(text).toContain("attachment");
    expect(text).toContain("assignee");
    expect(text).toContain("mentions");
    expect(text).toContain("author of 3");
    expect(text).toContain("deployment stage");
    expect(text).toContain("did not accept: bug;");
    expect(text).toContain("parent task");
  });
});
