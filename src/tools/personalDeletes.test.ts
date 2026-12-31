import { describe, it, expect } from "vitest";
import { parse, walk, callsIn, calleeName, type Node, type FunctionSite } from "../testing/guardSource.js";
import { parsedSources, outermostFunctions, writeSitesIn } from "../testing/writeSites.js";

/**
 * Every personal delete must check the row exists first. (TODO-523)
 *
 * `evolu.update` writes through `on conflict do update`, so an unknown id
 * does not fail: it inserts a new row carrying `isDeleted`. The tool answers
 * `success: true`, a tombstone for something that never existed syncs to
 * every device, and the user meets it in the bin as an item with no name.
 *
 * The shared twins got `assertRowExists` in TODO-434 and a test to hold it,
 * but that test matched `/^deleteShared/`, so the personal half of the same
 * vice went on unguarded. This is that test for the other half.
 *
 * Parsed since TODO-534: a body cut at "\n}\n" ran an arrow function into the
 * next one, and the proof of an exception could be the text of a comment.
 */

interface Delete {
  file: string;
  name: string;
  fn: FunctionSite;
  writes: Node[];
}

const literal = (n: Node) => (n?.type === "Literal" ? n.value : undefined);

/** Calls in a function whose callee and first argument match. */
const callsTo = (d: Delete, name: RegExp, first?: string) =>
  callsIn(d.fn.node).filter((c) => name.test(calleeName(c) ?? "") && (first === undefined || literal(c.arguments[0]) === first));

/** `throw new Error("<message>")` in code. */
function throwsError(d: Delete, message: string): boolean {
  let found = false;
  walk(d.fn.node, (n) => {
    if (n.type === "ThrowStatement" && n.argument?.type === "NewExpression" && literal(n.argument.arguments[0]) === message) found = true;
  });
  return found;
}

/** A string literal in code, not in a comment. */
function saysInCode(d: Delete, text: string): boolean {
  let found = false;
  walk(d.fn.node, (n) => {
    if (n.type === "Literal" && n.value === text) found = true;
  });
  return found;
}

/**
 * Deletes that guard themselves another way, each with its reason.
 *
 * Checked by name *and* by what the code does, so an exemption cannot outlive
 * the code that earned it. A proof reads the parsed code, never comments.
 */
const EXEMPT: Record<string, { why: string; proof: (d: Delete) => boolean }> = {
  "tools/tasks.ts:deleteTask": {
    why: "reads the task to take its code for the message, and throws if absent",
    proof: (d) => callsTo(d, /^selectFrom$/, "task").length > 0 && throwsError(d, "Task not found"),
  },
  "tools/tags.ts:removeTagFromTask": {
    why: "reads the taskTag row and answers 'was not assigned' when there is none",
    proof: (d) => callsTo(d, /^selectFrom$/, "taskTag").length > 0 && saysInCode(d, "Tag was not assigned to this task"),
  },
  "tools/taskMoveTool.ts:deleteInSource": {
    why: "nemaže samo, předává to `td_delete_task` nebo `td_delete_shared_task`, které řádek kontrolují (TODO-525)",
    proof: (d) =>
      d.writes.length === 0 &&
      callsTo(d, /^callTool$/).length > 0 &&
      saysInCode(d, "td_delete_task") &&
      saysInCode(d, "td_delete_shared_task"),
  },
  "tools/taskCascade.ts:deleteTaskRows": {
    why: "takes no row id: it writes only to rows it has just read, through the caller's write (TODO-563)",
    proof: (d) => d.writes.length === 0 && callsTo(d, /^childrenOf$/).length > 0,
  },
  "tools/userMessages.ts:deleteUserMessage": {
    why: "goes to the relay, not to Evolu, so there is no row to conjure",
    // A real request and no Evolu write; a word in a message is not enough. (TODO-534)
    proof: (d) => d.writes.length === 0 && callsTo(d, /^(fetch|signedFetch)$/).length > 0,
  },
};

function personalDeletes(): Delete[] {
  return parsedSources((f) => f.startsWith("tools/")).flatMap(({ file, parsed }) => {
    const writes = writeSitesIn(parsed, file);
    return outermostFunctions(parsed)
      .filter((fn) => /^(delete|remove)/.test(fn.name) && !fn.name.includes("Shared"))
      .map((fn) => ({
        file,
        name: fn.name,
        fn,
        writes: writes.filter((w) => w.call.start >= fn.start && w.call.end <= fn.end).map((w) => w.call),
      }));
  });
}

/** `assertRowExists(` in code, before the first write of the function. */
function checksFirst(d: Delete): boolean {
  const firstWrite = Math.min(...d.writes.map((w) => w.start));
  return callsTo(d, /^assertRowExists$/).some((c) => c.end <= firstWrite);
}

describe("personal deletes refuse an id that is not there", () => {
  const deletes = personalDeletes();

  it("finds them at all, so an empty sweep cannot pass", () => {
    // 21 when this was written: 17 guarded here, four exempt below.
    expect(deletes.length).toBeGreaterThanOrEqual(20);
  });

  it("every one either checks the row or is a recorded exception", () => {
    const unchecked = deletes
      .filter((d) => !checksFirst(d) && !(`${d.file}:${d.name}` in EXEMPT))
      .map((d) => `${d.file}:${d.name}`);
    expect(unchecked).toEqual([]);
  });

  it("each exception still does what it was excused for", () => {
    const broken: string[] = [];
    for (const [key, { proof }] of Object.entries(EXEMPT)) {
      const found = deletes.find((d) => `${d.file}:${d.name}` === key);
      if (!found) broken.push(`${key} is gone; drop it from EXEMPT`);
      else if (!proof(found)) broken.push(`${key} no longer guards itself`);
    }
    expect(broken).toEqual([]);
  });

  it("the detector notices a delete that skips the check, checks after writing, or checks in a comment", () => {
    const deleteIn = (src: string): Delete => {
      const p = parse(src, "probe.ts");
      const fn = outermostFunctions(p)[0]!;
      return { file: "probe.ts", name: fn.name, fn, writes: writeSitesIn(p, "probe.ts").map((w) => w.call) };
    };
    expect(checksFirst(deleteIn('const deleteThing = async (evolu, args) => {\n  evolu.update("thing", { id: args.id });\n};'))).toBe(false);
    expect(checksFirst(deleteIn('async function deleteThing(evolu, args) {\n  evolu.update("thing", { id: args.id });\n  await assertRowExists(evolu, "thing", args.id);\n}'))).toBe(false);
    expect(checksFirst(deleteIn('async function deleteThing(evolu, args) {\n  // await assertRowExists(evolu, "thing", args.id);\n  evolu.update("thing", { id: args.id });\n}'))).toBe(false);
    expect(checksFirst(deleteIn('async function deleteThing(evolu, args) {\n  await assertRowExists(evolu, "thing", args.id);\n  evolu.update("thing", { id: args.id });\n}'))).toBe(true);
  });

  it("a proof is read from code, not from a comment", () => {
    const d = (src: string): Delete => {
      const p = parse(src, "probe.ts");
      return { file: "probe.ts", name: "deleteTask", fn: outermostFunctions(p)[0]!, writes: [] };
    };
    expect(throwsError(d('function deleteTask() {\n  // throw new Error("Task not found");\n}'), "Task not found")).toBe(false);
    expect(throwsError(d('function deleteTask() {\n  throw new Error("Task not found");\n}'), "Task not found")).toBe(true);
  });
});
