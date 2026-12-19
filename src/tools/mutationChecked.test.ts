import { describe, it, expect } from "vitest";
import { functionNamed, parse, walk, type Node, type Parsed } from "../testing/guardSource.js";
import { writeSitesIn, parsedSources, hasKey, propertyValue, unwrap, type WriteSite } from "../testing/writeSites.js";

/**
 * No write may have its result thrown away. (TODO-112)
 *
 * `evolu.update` and friends answer whether the row was written. Round XI
 * found 25 places that bound the answer to `result` and never looked at it,
 * 22 of them in the shared tools, including `updateSharedTask`,
 * `updateSharedProject` and `updateSharedMember`. Those three then logged the
 * change into the activity feed and returned `success: true` for a write that
 * might never have happened - the same shape the app fixed in its TODO-442.
 *
 * `assertMutation` and the convention already existed; these sites had simply
 * fallen out of it, quietly, one at a time. Hence a test rather than a
 * re-reading: a new one fails here instead of waiting for the next audit.
 *
 * The first version matched `const result = x.update(` line by line. A write
 * whose result was not bound at all, or bound to any other name, was not seen,
 * and that is how three bare shared writes in createSharedTask and
 * deleteSharedTask slipped past it. Now every write in src is found by
 * parsing, whatever its receiver is called. (TODO-534)
 */

function checked(site: WriteSite): boolean {
  return site.inAssertMutation || hasKey(site.options, "onError");
}

/**
 * Writes left unchecked, keyed `file:function:table`. (TODO-534)
 *
 * Kept by key rather than by line so an edit above does not break it, and
 * each one must still exist, so an entry cannot outlive its write.
 */
const UNCHECKED: Record<string, string> = {
  // A history row must never turn a made change into a reported failure.
  "tools/sharedAccess.ts:logSharedActivity:activityLog": "never throws, see its doc comment",
  "utils/activityLog.ts:logTaskUpdate:activityLog": "activity log, same rule",
  "utils/activityLog.ts:logTaskCreate:activityLog": "activity log, same rule",
  "utils/activityLog.ts:logTaskDelete:activityLog": "activity log, same rule",
  "utils/activityLog.ts:logActivity:activityLog": "activity log, same rule",
  // Default tags are non-fatal: the task is saved before them.
  "tools/tasks.ts:applyDefaultTags:taskTag": "non-fatal by design, see its doc comment",
  "tools/shared.ts:createSharedTask:taskTag": "non-fatal by design, inside try/catch",
  "tools/tasks.ts:cascadeDeleteTaskChildren:worklog": "tombstones, see its doc comment",
  "tools/tasks.ts:cascadeDeleteTaskChildren:attachment": "tombstones, see its doc comment",
  "tools/tasks.ts:cascadeDeleteTaskChildren:taskLink": "tombstones, see its doc comment",
  // OPEN: found by this test, not decided in TODO-534. Listed so the rest is
  // held; each one needs a decision, not company.
  "tools/tasks.ts:createTask:task": "OPEN: the updatedAt touch, twin of the one fixed in createSharedTask",
  "tools/attachments.ts:uploadAttachment:attachmentChunk": "OPEN: content chunks written without a check",
  "tools/attachments.ts:deleteAttachment:attachmentChunk": "OPEN: chunk tombstones written without a check",
  "tools/shared.ts:uploadSharedAttachment:attachmentChunk": "OPEN: content chunks written without a check",
};

const keyOf = (s: WriteSite) => `${s.file}:${s.enclosing?.name ?? "<top level>"}:${s.table ?? "?"}`;

const sources = parsedSources();
const sites = sources.flatMap(({ file, parsed }) => writeSitesIn(parsed, file));

describe("every write checks whether it wrote", () => {
  it("finds the writes at all, so an empty sweep cannot pass", () => {
    // 115 when this was written, 44 of them to the shared instance.
    expect(sites.length).toBeGreaterThan(100);
    expect(sites.filter(checked).length).toBeGreaterThan(80);
  });

  it("every write is inside assertMutation( or passes onError", () => {
    const bare = sites
      .filter((s) => !checked(s) && !(keyOf(s) in UNCHECKED))
      .map((s) => `${s.file}:${s.line} ${keyOf(s)}`);
    expect(bare).toEqual([]);
  });

  it("every exception still names a write that is there and unchecked", () => {
    const live = new Set(sites.filter((s) => !checked(s)).map(keyOf));
    expect(Object.keys(UNCHECKED).filter((k) => !live.has(k))).toEqual([]);
  });

  it("leaves no bound mutation result unread", () => {
    const out: string[] = [];
    for (const { file, parsed } of sources) {
      for (const s of writeSitesIn(parsed, file)) {
        const name = boundName(parsed, s.call);
        if (!name) continue;
        if (referencesTo(s.enclosing?.node ?? parsed.program, name) === 0) out.push(`${file}:${s.line} ${name}`);
      }
    }
    expect(out).toEqual([]);
  });
});

/** The variable a write's result is bound to, through casts: `const x = evolu.insert(...)`. */
function boundName(parsed: Parsed, call: Node): string | undefined {
  let name: string | undefined;
  walk(parsed.program, (n) => {
    if (n.type === "VariableDeclarator" && n.id?.type === "Identifier" && unwrap(n.init) === call) name = n.id.name;
  });
  return name;
}

/** Reads of a name in a subtree: not its declaration, not a property key. */
function referencesTo(scope: Node, name: string): number {
  let count = 0;
  walk(scope, (n, parent) => {
    if (n.type !== "Identifier" || n.name !== name) return;
    if (parent?.type === "VariableDeclarator" && parent.id === n) return;
    if (parent?.type === "MemberExpression" && parent.property === n && !parent.computed) return;
    if (parent?.type === "Property" && parent.key === n && !parent.shorthand && !parent.computed) return;
    count++;
  });
  return count;
}

describe("the detector itself", () => {
  const find = (src: string) => writeSitesIn(parse(src, "probe.ts"), "probe.ts");

  it("flags a bare write through any name, bound or not", () => {
    const s = find('function f(db) {\n  db.update("task", { id });\n  const x = (other as any).insert("task", {});\n}');
    expect(s.map(checked)).toEqual([false, false]);
  });

  it("accepts assertMutation( around the call, casts and all, and onError in the options", () => {
    const s = find('assertMutation("a", (e.update("t", {}) as any));\ne.insert("t", {}, { owner, onError: w.onError } as any);');
    expect(s.map(checked)).toEqual([true, true]);
  });

  it("does not take onError from a comment or from the values", () => {
    const s = find('e.update("t", { onError: 1 }); // onError: waiter.onError\ne.update("t", {}, { owner } /* onError */);');
    expect(s.map(checked)).toEqual([false, false]);
  });

  it("a write handed to some other function is not checked", () => {
    expect(find('log("a", e.update("t", {}));').map(checked)).toEqual([false]);
  });

  it("leaves hashing alone", () => {
    expect(find('createHash("sha256").update(body, "utf8").digest("hex");')).toEqual([]);
  });

  it("notices a bound result that nothing reads, whatever its name", () => {
    const p = parse('function f() {\n  const written = e.insert("t", {}, { onError });\n  return { written: 1 };\n}');
    const [s] = writeSitesIn(p, "probe.ts");
    expect(boundName(p, s!.call)).toBe("written");
    expect(referencesTo(s!.enclosing!.node, "written")).toBe(0);
  });
});

/**
 * A bulk write must learn whether its batch was stored. (TODO-523)
 *
 * `waitForSync()` on its own is a delay. It cannot tell a stored batch from
 * a refused one, so the two personal bulk tools answered `successCount: 20`
 * for twenty writes that never landed - the shared twin has armed its batch
 * from a waiter since TODO-434.
 */
describe("bulk task writes are armed with a waiter", () => {
  const BULK = ["bulkUpdateTasks", "bulkDeleteTasks"];
  const tasks = sources.find((s) => s.file === "tools/tasks.ts")!;

  for (const name of BULK) {
    it(`${name} passes the waiter's onError to its writes and waits on it`, () => {
      // Parsed, not cut at "\n}\n", so a body cannot run into the next function. (TODO-534)
      const fn = functionNamed(tasks.parsed, name);
      const own = writeSitesIn(tasks.parsed, tasks.file).filter((s) => s.call.start >= fn.start && s.call.end <= fn.end);
      expect(own.length, `${name} writes`).toBeGreaterThan(0);
      for (const s of own) {
        const onError = unwrap(propertyValue(s.options, "onError"));
        expect(onError?.type === "MemberExpression" ? onError.object?.name : undefined, `${name}:${s.line}`).toBe("waiter");
      }
      let waits = 0;
      walk(fn.node, (n) => {
        const c = n.type === "AwaitExpression" ? n.argument : undefined;
        if (c?.type === "CallExpression" && c.callee?.object?.name === "waiter" && c.callee?.property?.name === "waitForSync") waits++;
      });
      expect(waits, `${name} awaits waiter.waitForSync()`).toBeGreaterThan(0);
    });
  }
});
