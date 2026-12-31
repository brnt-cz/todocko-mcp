import { describe, it, expect } from "vitest";
import { tools } from "./index.js";
import { readSrc, parse, functionsIn, functionNamed, functionBody, callsIn, calleeName, walk, lineOf, type Node } from "../testing/guardSource.js";

/**
 * How the move is put together. (TODO-525)
 *
 * Whether the move works is not decided here but in `taskMove.live.test.ts`,
 * which runs it over two live instances: these guards were green for as long as
 * the tool could not move anything. (TODO-553) What they still catch is what
 * the next edit would most likely break: the order of the steps, and a write
 * the move makes on its own.
 *
 * Every check reads the parsed source with comments removed, so a comment that
 * quotes the right code cannot satisfy it, and a step is found by its call,
 * not by the exact text around it. (TODO-534)
 */

const FILE = "tools/taskMoveTool.ts";
const source = readSrc(FILE);
const parsed = parse(source, FILE);

/** Tool names (`td_*` string literals) anywhere in a call's arguments. */
function toolNames(call: Node): string[] {
  const names: string[] = [];
  for (const argument of call.arguments ?? []) {
    walk(argument, (n) => {
      if (n.type === "Literal" && typeof n.value === "string" && n.value.startsWith("td_")) names.push(n.value);
    });
  }
  return names;
}

/** Calls named `name` inside the function `fn`. */
function callsNamed(fn: string, name: string): Node[] {
  return callsIn(functionNamed(parsed, fn).node).filter((c) => calleeName(c) === name);
}

/** Name of the innermost named function around an offset. */
function enclosingFunction(offset: number): string | undefined {
  const around = functionsIn(parsed).filter((f) => f.start <= offset && offset < f.end);
  around.sort((a, b) => a.end - a.start - (b.end - b.start));
  return around[0]?.name;
}

describe("td_move_task is registered", () => {
  it("is in the tool list with its required arguments", () => {
    const tool = tools.find((t) => t.name === "td_move_task");
    expect(tool).toBeDefined();
    expect((tool!.inputSchema as { required?: string[] }).required).toEqual(["taskId", "targetProjectId"]);
  });
});

describe("the move creates nothing on its own", () => {
  it("creates tasks in the target through the existing tools, not by a direct insert", () => {
    // Creating a task carries the code derivation under a lock, the tier check,
    // the history entry and, in the shared instance, the mandatory `{ owner }`.
    // Three of the four can be forgotten without a sound.
    expect(callsNamed("createInTarget", "callTool").flatMap(toolNames).sort()).toEqual(["td_create_shared_task", "td_create_task"]);
  });

  it("never writes to Evolu directly: no insert, upsert or update (TODO-534)", () => {
    const direct: string[] = [];
    for (const call of callsIn(parsed.program)) {
      let e = call.callee;
      if (e?.type === "ChainExpression") e = e.expression;
      if (e?.type !== "MemberExpression") continue;
      // obj.insert(…) and obj["insert"](…) alike.
      const name = e.computed ? (e.property?.type === "Literal" ? String(e.property.value) : undefined) : e.property?.name;
      if (name && ["insert", "upsert", "update"].includes(name)) {
        direct.push(`${name} at line ${lineOf(source, call.start)}`);
      }
    }
    expect(direct).toEqual([]);
  });
});

describe("order of the steps", () => {
  it("deletes the source only after the copy and its check (TODO-534, TODO-553)", () => {
    const copies = callsNamed("moveTask", "copyRelated");
    const checks = callsNamed("moveTask", "verifyCopy");
    const deletes = callsNamed("moveTask", "deleteInSource");
    expect(copies).toHaveLength(1);
    expect(deletes.length).toBeGreaterThan(0);
    // Half a task in someone else's project is worse than a failed move.
    const firstDelete = Math.min(...deletes.map((d) => d.start));
    expect(checks).toHaveLength(1);
    expect(checks[0].start).toBeGreaterThan(copies[0].end);
    expect(firstDelete).toBeGreaterThan(checks[0].end);
  });

  it("deletes the source from moveTask only (TODO-534)", () => {
    // A call tucked into a helper that runs before the copy would slip past
    // the order check above, so moveTask has to be the only call site.
    const sites = callsIn(parsed.program)
      .filter((c) => calleeName(c) === "deleteInSource")
      .map((c) => enclosingFunction(c.start));
    expect(sites.length).toBeGreaterThan(0);
    expect(new Set(sites)).toEqual(new Set(["moveTask"]));
  });

  it("deletes tasks only in rollback and deleteInSource (TODO-534)", () => {
    const sites = callsIn(parsed.program)
      .filter((c) => calleeName(c) === "callTool" && toolNames(c).some((n) => ["td_delete_task", "td_delete_shared_task"].includes(n)))
      .map((c) => enclosingFunction(c.start));
    expect(new Set(sites)).toEqual(new Set(["rollback", "deleteInSource"]));
  });

  it("a failed copy cleans up the target and leaves the source alone", () => {
    const tries: Node[] = [];
    walk(functionNamed(parsed, "moveTask").node, (n) => {
      if (n.type === "TryStatement") tries.push(n);
    });
    const copyTry = tries.find((t) => callsIn(t.block).some((c) => calleeName(c) === "createInTarget"));
    expect(copyTry, "the target tasks are created inside a try").toBeDefined();
    const handler = copyTry!.handler;
    expect(handler, "that try has a catch").toBeTruthy();
    const handlerCalls = callsIn(handler).map(calleeName);
    expect(handlerCalls).toContain("rollback");
    expect(handlerCalls).not.toContain("deleteInSource");
    expect(source.slice(handler.start, handler.end)).toContain("nothing was deleted");
  });

  it("creates parents before children", () => {
    // `subtreeInOrder` guarantees it and has its own tests; this checks it is
    // really used and the parent's new id is looked up in the map.
    const body = functionBody(source, "moveTask", FILE);
    expect(body).toContain("subtreeInOrder(");
    expect(body).toContain("parentTaskId: parentId ? idMap.get(parentId) ?? null : null");
  });
});

describe("nothing is lost silently", () => {
  it("counts an empty attachment as a loss, not as moved", () => {
    expect(functionBody(source, "copyRelated", FILE)).toContain("losses.droppedEmptyAttachments++");
  });

  it("counts a dropped assignee too", () => {
    expect(functionBody(source, "moveTask", FILE)).toContain("losses.droppedAssignees++");
  });

  it("returns the losses to the caller, not only to the log", () => {
    const body = functionBody(source, "moveTask", FILE);
    expect(body).toContain("describeLosses(losses)");
    expect(body).toContain("...(note ? { note } : {})");
  });
});

describe("the shared instance is filtered by owner", () => {
  it("reading shared rows filters by ownerId", () => {
    // Without it the move would carry rows of other shared projects, which
    // sit side by side in the same instance.
    expect(functionBody(source, "sharedReader", FILE)).toContain("(r.ownerId as string) === ownerId");
  });
});
