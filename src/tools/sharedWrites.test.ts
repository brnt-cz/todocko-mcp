import { describe, it, expect } from "vitest";
import { parse, walk, callsIn, calleeName, type Node, type Parsed, type FunctionSite } from "../testing/guardSource.js";
import {
  sharedWriteSitesIn,
  writeSitesIn,
  parsedSources,
  outermostFunctions,
  propertyValue,
  hasKey,
  unwrap,
  type WriteSite,
} from "../testing/writeSites.js";

/**
 * Every write to the shared instance must name the owner (TODO-299).
 *
 * Since Evolu 8.20.3 the option is `{ owner }`, the whole SharedOwner with its
 * write key (TODO-427). A leftover `{ ownerId }` is ignored the same way a
 * missing one is, so the old shape counts as missing here.
 *
 * `projectEvolu.insert/update` without `{ owner }` does not fail. The row
 * lands under the shared instance's own throwaway owner, where no relay
 * subscription reaches it and every list query filters it out, and the tool
 * still answers `success`. That is how shared project notes and documents were
 * silently discarded across six call sites while tsc stayed green.
 *
 * A source-level check because there is no way to unit test this: the failure
 * only shows up against a live Evolu instance, and the wrong calls looked
 * exactly like the right ones.
 *
 * Parsed since TODO-534. The regex knew only the name `projectEvolu`, only
 * `insert` and `update`, only src/tools, and took `owner` from anywhere in the
 * text of the call, a comment or the row's values included.
 */

const sources = parsedSources();

/** `{ owner: x }` or `{ owner }` in the options, the third argument. Nowhere else. */
function namesOwner(site: WriteSite): boolean {
  const value = unwrap(propertyValue(site.options, "owner"));
  return value?.type === "Identifier" && value.name !== "undefined";
}

const sharedSites = sources.flatMap(({ file, parsed }) => sharedWriteSitesIn(parsed, file));

describe("writes to the shared instance", () => {
  it("finds the call sites at all, so a silent zero cannot pass", () => {
    // 44 when this was written.
    expect(sharedSites.length).toBeGreaterThanOrEqual(40);
  });

  it("every shared write names the owner", () => {
    const missing = sharedSites.filter((s) => !namesOwner(s)).map((s) => `${s.file}:${s.line} ${s.method}("${s.table}")`);
    expect(missing).toEqual([]);
  });
});

describe("the detector itself", () => {
  const shared = (src: string) => sharedWriteSitesIn(parse(src, "probe.ts"), "probe.ts");
  const wrap = (body: string) => `async function f() {\n  const projectEvolu = getProjectEvolu();\n  ${body}\n}`;

  it("flags a write with no owner", () => {
    const [s] = shared(wrap('projectEvolu.insert("projectNote", { title: "x" }, { onSuccess: w.onSuccess, onError: w.onError });'));
    expect(namesOwner(s!)).toBe(false);
  });

  it("flags the pre-8.20.3 ownerId, which Evolu now ignores", () => {
    const [s] = shared(wrap('projectEvolu.insert("projectNote", { title: "x" }, { ownerId: owner.id });'));
    expect(namesOwner(s!)).toBe(false);
  });

  it("accepts a write that has one, written out or shorthand", () => {
    const s = shared(wrap('projectEvolu.insert("n", {}, { owner: sharedOwner });\nprojectEvolu.upsert("n", {}, { owner } as any);'));
    expect(s.map(namesOwner)).toEqual([true, true]);
  });

  it("does not take owner from the row's values or from a comment", () => {
    const s = shared(wrap('projectEvolu.update("n", { owner: sharedOwner }, { onError }); // { owner: sharedOwner }\nprojectEvolu.update("n", {} /* owner: sharedOwner */);'));
    expect(s.map(namesOwner)).toEqual([false, false]);
  });

  it("finds upsert, any variable bound to getProjectEvolu() and the call itself", () => {
    const src = [
      "function a() {",
      "  const pe = getProjectEvolu()!;",
      '  pe.upsert("n", {});',
      "}",
      'function b() { getProjectEvolu()!.insert("n", {}); }',
      'function c(evolu) { evolu.insert("n", {}); }',
    ].join("\n");
    expect(shared(src).map((s) => `${s.method}:${s.line}`)).toEqual(["upsert:3", "insert:5"]);
  });

  it("a binding counts only inside its own function", () => {
    const src = 'function a() { const evolu = getProjectEvolu(); }\nfunction b(evolu) { evolu.insert("n", {}); }';
    expect(shared(src)).toEqual([]);
  });

  it("reads past a long argument list, which a fixed window cannot", () => {
    const [s] = shared(wrap(`projectEvolu.insert(\n  "task",\n  {\n${"    f: 1,\n".repeat(40)}  },\n  { owner: sharedOwner }\n);`));
    expect(namesOwner(s!)).toBe(true);
  });
});

/** Does a node at `before` precede `at`? Calls after the write do not guard it. */
const precedes = (n: Node, at: Node) => n.end <= at.start;

/** `assertRowExists(evolu, "task", ...)` or the older select-and-throw, before the write. */
function guardsTask(fn: FunctionSite, write: Node): boolean {
  const calls = callsIn(fn.node).filter((c) => precedes(c, write));
  const literal = (n: Node) => (n?.type === "Literal" ? n.value : undefined);
  if (calls.some((c) => calleeName(c) === "assertRowExists" && literal(c.arguments[1]) === "task")) return true;
  const selectsTask = calls.some((c) => calleeName(c) === "selectFrom" && literal(c.arguments[0]) === "task");
  let throwsNotFound = false;
  walk(fn.node, (n) => {
    if (n.type !== "ThrowStatement" || !precedes(n, write)) return;
    const msg = n.argument?.type === "NewExpression" ? n.argument.arguments[0] : undefined;
    if (typeof literal(msg) === "string" && /not found/i.test(literal(msg))) throwsNotFound = true;
  });
  return selectsTask && throwsNotFound;
}

/**
 * Every tool that writes a child of a task must check the task first (TODO-300).
 *
 * Without it the row is written against an id nothing resolves. Every listing
 * goes through taskId, so it is never read back, and the tool answers
 * `success` with an id. Measured before the fix: one orphan row in taskComment
 * and one in checklistItem from two calls with a made-up task id, while
 * td_add_worklog refused the same call with "Task not found".
 *
 * Source-level for the same reason as the owner check above: three tools
 * behaved three different ways and all of them compiled.
 *
 * The writers are found, not listed: every insert in src/tools whose row
 * carries `taskId`. A hand-kept list of eight missed three. (TODO-534)
 */
describe("tools that write a child of a task", () => {
  /** Inserts that carry taskId but take it from somewhere already checked. */
  const NOT_CHILD_WRITERS: Record<string, string> = {
    "tools/shared.ts:createSharedTask": "default tags of the task it has just inserted",
    "tools/tasks.ts:applyDefaultTags": "default tags of the task createTask has just inserted",
    "tools/sharedAccess.ts:logSharedActivity": "history row, written by a caller that has checked",
    // Left open in TODO-534: taskId is optional here and may name a task in a
    // shared project, which this personal-instance tool cannot look up.
    "tools/mentions.ts:createMention": "optional taskId, may name a shared task",
  };

  const writers = sources
    .filter(({ file }) => file.startsWith("tools/"))
    .flatMap(({ file, parsed }) =>
      writeSitesIn(parsed, file)
        .filter((s) => s.method === "insert" && hasKey(s.call.arguments[1], "taskId") && s.enclosing)
        .map((s) => ({ key: `${file}:${s.enclosing!.name}`, site: s })),
    );

  it("finds them at all", () => {
    // 15 when this was written, 9 of them checked.
    expect(writers.length).toBeGreaterThanOrEqual(12);
  });

  it("every one refuses a task that is not there", () => {
    const unguarded = writers
      .filter((w) => !(w.key in NOT_CHILD_WRITERS) && !guardsTask(w.site.enclosing!, w.site.call))
      .map((w) => `${w.key}:${w.site.line}`);
    expect(unguarded).toEqual([]);
  });

  it("every exception still names a writer that is there", () => {
    const live = new Set(writers.map((w) => w.key));
    expect(Object.keys(NOT_CHILD_WRITERS).filter((k) => !live.has(k))).toEqual([]);
  });

  it("the detector notices an unguarded body, a guard after the write, and a guard in a comment", () => {
    const check = (src: string) => {
      const p = parse(src, "probe.ts");
      const [s] = writeSitesIn(p, "probe.ts");
      return guardsTask(s!.enclosing!, s!.call);
    };
    expect(check('async function a(e, args) {\n  e.insert("taskComment", { taskId: args.taskId });\n}')).toBe(false);
    expect(check('async function a(e, args) {\n  e.insert("x", { taskId });\n  await assertRowExists(e, "task", args.taskId);\n}')).toBe(false);
    expect(check('async function a(e, args) {\n  // await assertRowExists(e, "task", args.taskId);\n  e.insert("x", { taskId });\n}')).toBe(false);
    expect(check('async function a(e, args) {\n  await assertRowExists(e, "task", args.taskId);\n  e.insert("x", { taskId });\n}')).toBe(true);
  });
});

/**
 * Every shared write goes through the permission gate (TODO-434).
 *
 * The shared tools used to open the owner with `getSharedOwner` directly, which
 * checks only that the secret fits the id. A member with read-only access
 * could then edit tasks, delete the project or change members through this
 * server while the app refused the same. `resolveSharedOwner(args, access)`
 * reads the user's projectRef and applies the app's rules; this keeps a new
 * tool from going round it, the same way the owner check above keeps a new
 * write from forgetting `{ owner }`.
 */
describe("shared writes pass the permission gate", () => {
  /**
   * Files are found, not listed. (TODO-515) Any file in src with a write to
   * the shared instance, since TODO-534 by parsing and outside tools too.
   */
  const GATED = sources.filter(({ file, parsed }) => sharedWriteSitesIn(parsed, file).length > 0);

  it("finds the files with shared writes at all", () => {
    expect(GATED.length).toBeGreaterThanOrEqual(3);
  });

  /**
   * A function that is handed the owner, rather than opening it, is already
   * behind the gate: `logSharedActivity` and the like get `sharedOwner` from a
   * caller that resolved it. Narrow on purpose: a parameter named
   * `sharedOwner` typed `SharedOwner`, not an owner opened inside the body.
   */
  function receivesOwner(parsed: Parsed, fn: FunctionSite): boolean {
    return fn.node.params.some((p: Node) => {
      const id = p.type === "TSParameterProperty" ? p.parameter : p;
      const type = id?.typeAnnotation;
      return (
        id?.type === "Identifier" &&
        id.name === "sharedOwner" &&
        !!type &&
        /\bSharedOwner\b/.test(parsed.source.slice(type.start, type.end))
      );
    });
  }

  /** The access a function asks `resolveSharedOwner` for, from code, not comments. */
  function gateOf(fn: FunctionSite): string | undefined {
    const gate = callsIn(fn.node).find((c) => calleeName(c) === "resolveSharedOwner" && c.arguments.length === 2);
    const level = gate?.arguments[1];
    return level?.type === "Literal" ? level.value : undefined;
  }

  // bulkDeleteSharedTasks writes through deleteSharedTask.
  const delegates = (fn: FunctionSite) =>
    callsIn(fn.node).some((c) => calleeName(c) === "deleteSharedTask" && unwrap(c.arguments[0])?.type === "ObjectExpression");

  const writers = GATED.flatMap(({ file, parsed }) => {
    const sites = sharedWriteSitesIn(parsed, file);
    return outermostFunctions(parsed)
      .filter((fn) => sites.some((s) => s.call.start >= fn.start && s.call.end <= fn.end) || delegates(fn))
      .filter((fn) => !receivesOwner(parsed, fn))
      .map((fn) => ({ file, name: fn.name, fn }));
  });

  it("finds the write functions at all", () => {
    // 39 when this was written: 32 in shared.ts, three each for notes and docs.
    expect(writers.length).toBeGreaterThanOrEqual(39);
  });

  it("the exception holds only for an owner in the signature", () => {
    const fn = (src: string) => {
      const p = parse(src, "probe.ts");
      return receivesOwner(p, outermostFunctions(p)[0]!);
    };
    expect(fn("function f(sharedOwner: SharedOwner) {}")).toBe(true);
    // An owner opened inside the body does not earn it: such a function can
    // go round the gate, which is why this test is here.
    expect(fn("function f(args: X) {\n  const sharedOwner: SharedOwner = open();\n}")).toBe(false);
    expect(fn("function f(args: X /* sharedOwner: SharedOwner */) {}")).toBe(false);
  });

  it("every one of them asks for write or admin access", () => {
    const ungated = writers.filter((w) => !["write", "admin"].includes(gateOf(w.fn) ?? "")).map((w) => `${w.file}:${w.name}`);
    expect(ungated).toEqual([]);
  });

  /**
   * What the app reserves for the owner or an admin: project settings and its
   * deletion, the deployment tab (stages and repository links), tag
   * management and members (Modal.vue's tab gates, ProjectsView's handlers).
   * Assigning a tag to a task only needs write, as in the app's context menu.
   */
  const ADMIN_ONLY = [
    "updateSharedProject",
    "updateSharedMember",
    "createSharedDeploymentStage",
    "updateSharedDeploymentStage",
    "deleteSharedDeploymentStage",
    "createSharedRepositoryLink",
    "updateSharedRepositoryLink",
    "deleteSharedRepositoryLink",
    "createSharedTag",
    "updateSharedTag",
    "deleteSharedTag",
  ];

  for (const name of ADMIN_ONLY) {
    it(`${name} requires admin`, () => {
      const w = writers.find((x) => x.name === name);
      expect(w, `${name} is a shared write`).toBeDefined();
      expect(gateOf(w!.fn)).toBe("admin");
    });
  }

  it("no function opens a shared owner without the gate", () => {
    const allowed = new Set([
      // The gate itself.
      "tools/sharedAccess.ts:resolveSharedOwner",
      // Opens every joined project for the read-only analytics; never writes.
      "tools/shared.ts:withAllSharedOwners",
      // Re-registers owners already opened for sync after a key rotation.
      "evolu.ts:refreshSharedWriteKeys",
    ]);
    const direct: string[] = [];
    for (const { file, parsed } of sources) {
      for (const fn of outermostFunctions(parsed)) {
        if (callsIn(fn.node).some((c) => calleeName(c) === "getSharedOwner") && !allowed.has(`${file}:${fn.name}`)) {
          direct.push(`${file}:${fn.name}`);
        }
      }
    }
    expect(direct).toEqual([]);
  });

  it("every shared delete checks the row exists first (S18)", () => {
    const deletes = writers.filter((w) => /^deleteShared/.test(w.name));
    expect(deletes.length).toBeGreaterThanOrEqual(11);
    const unchecked = deletes
      .filter((w) => !callsIn(w.fn.node).some((c) => calleeName(c) === "assertRowExists"))
      .map((w) => `${w.file}:${w.name}`);
    expect(unchecked).toEqual([]);
  });

  it("the detector notices a write that skips the gate, also in an arrow function", () => {
    const p = parse(
      [
        "const sneaky = async (args) => {",
        "  const pe = getProjectEvolu();",
        "  const o = getSharedOwner(args.sharedOwnerId, args.ownerSecret);",
        '  pe.update("task", {}, { owner: o });',
        "};",
        "async function gated(args) {",
        '  const sharedOwner = await resolveSharedOwner(args, "write");',
        "}",
      ].join("\n"),
      "probe.ts",
    );
    const [sneaky, gated] = outermostFunctions(p);
    expect(sneaky!.name).toBe("sneaky");
    expect(sharedWriteSitesIn(p, "probe.ts")).toHaveLength(1);
    expect(gateOf(sneaky!)).toBeUndefined();
    expect(gateOf(gated!)).toBe("write");
  });
});

/**
 * Registrations are counted, so an open one that is never given back keeps the
 * project open for the life of the process. (TODO-563)
 */
describe("useSharedOwner is always given back", () => {
  it("each one stands right before a try whose finally stops using the owner", () => {
    const loose: string[] = [];
    let seen = 0;
    for (const { file, parsed } of sources.filter((s) => s.file.startsWith("tools/"))) {
      walk(parsed.program, (n) => {
        if (n.type !== "BlockStatement") return;
        n.body.forEach((statement: Node, i: number) => {
          const call = statement.type === "ExpressionStatement" ? statement.expression : undefined;
          if (call?.type !== "CallExpression" || calleeName(call) !== "useSharedOwner") return;
          seen++;
          const next = n.body[i + 1];
          const stops = next?.type === "TryStatement" && next.finalizer && callsIn(next.finalizer).some((c) => calleeName(c) === "stopUsingSharedOwner");
          if (!stops) loose.push(`${file}:${parsed.source.slice(0, statement.start).split("\n").length}`);
        });
      });
    }
    expect(seen).toBeGreaterThan(50);
    // withAllSharedOwners opens several and closes them in one finally.
    expect(loose).toHaveLength(1);
    expect(loose[0]).toMatch(/^tools\/shared\.ts:/);
  });
});
