import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { assertMutation, classifyUnreachableRelay, contentField, resolveCompletedAt, effectiveCreatedAt, MAX_RICH_TEXT_LENGTH, richTextLimitFromEvolu, resolveUploadPath, relayHttpBase, assertRequiredArgs, assertRowExists, judgeSyncFreshness, isSocketUnanswered, loadQueryWithTimeout, withLoadQueryTimeout, describeDefect, assertNotSharedProject, sharedCounterpartTool, assertArgTypes,
  getTierLimits,
  tierAttachmentRefusal,
} from "./pure.js";

/**
 * These guard the v7 -> v8 change in what a mutation returns (TODO-88).
 *
 * v7 gave back a `Result`, so this helper asserted `result.ok`. v8 returns the
 * row as `{ id }` and raises on an invalid change, so `ok` is absent — the
 * assertion then failed on every successful write, and 40-odd call sites
 * across the tools reported "failed" for changes they had just applied.
 */
describe("assertMutation", () => {
  it("accepts what v8 actually returns", () => {
    expect(() => assertMutation("insert", { id: "ctl8XKoIV189fSIai4EjAQ" })).not.toThrow();
  });

  it("does not require an `ok` field, which v8 never sets", () => {
    // The exact shape that used to throw. If this test fails, every update and
    // delete tool is reporting failure for a write that went through.
    expect(() => assertMutation("update", { id: "abc" } as { id: string; ok?: boolean })).not.toThrow();
  });

  it("still catches a mutation that came back without a row id", () => {
    expect(() => assertMutation("update", {})).toThrow(/no row id/);
    expect(() => assertMutation("update", { id: "" })).toThrow(/no row id/);
    expect(() => assertMutation("update", { id: 42 })).toThrow(/no row id/);
  });

  it("names the operation in the message, so the caller knows which write", () => {
    expect(() => assertMutation("deleteChecklistItem", {})).toThrow(/deleteChecklistItem/);
  });
});

describe("resolveUploadPath (TODO-286)", () => {
  const base = "/tmp/todocko-upload-test";

  beforeEach(() => {
    process.env.TODOCKO_UPLOAD_DIR = base;
  });

  afterEach(() => {
    delete process.env.TODOCKO_UPLOAD_DIR;
    delete process.env.TODOCKO_DOWNLOAD_DIR;
  });

  it("accepts a relative path inside the base", () => {
    expect(resolveUploadPath("shot.png")).toBe(`${base}/shot.png`);
    expect(resolveUploadPath("sub/shot.png")).toBe(`${base}/sub/shot.png`);
  });

  it("refuses an absolute path outside the base", () => {
    expect(() => resolveUploadPath("/etc/passwd")).toThrow(/escapes/);
    expect(() => resolveUploadPath("/home/someone/.ssh/id_ed25519")).toThrow(/escapes/);
  });

  it("refuses a traversal escape", () => {
    expect(() => resolveUploadPath("../secrets.txt")).toThrow(/escapes/);
    expect(() => resolveUploadPath("sub/../../secrets.txt")).toThrow(/escapes/);
  });

  it("refuses a sibling directory that merely shares the prefix", () => {
    process.env.TODOCKO_UPLOAD_DIR = "/tmp/uploads";
    expect(() => resolveUploadPath("../uploads-evil/x.png")).toThrow(/escapes/);
  });

  it("refuses a dotfile even inside the base", () => {
    // The attacks worth caring about name a dotfile: .env, .npmrc, .git/config.
    expect(() => resolveUploadPath(".env")).toThrow(/dotfile/);
    expect(() => resolveUploadPath("sub/.npmrc")).toThrow(/dotfile/);
    expect(() => resolveUploadPath(".git/config")).toThrow(/dotfile/);
  });

  it("falls back to the download directory when no upload directory is set", () => {
    delete process.env.TODOCKO_UPLOAD_DIR;
    process.env.TODOCKO_DOWNLOAD_DIR = "/tmp/todocko-dl";
    expect(resolveUploadPath("a.png")).toBe("/tmp/todocko-dl/a.png");
  });
});

describe("relayHttpBase (TODO-288)", () => {
  it("keeps an https URL as it is", () => {
    expect(relayHttpBase("https://relay.todocko.cz")).toBe("https://relay.todocko.cz");
  });

  it("converts the websocket schemes the sync layer accepts", () => {
    // TODOCKO_RELAY_URL may hold wss:// (TODO-266). fetch() throws on it, which
    // surfaced as "fetch failed" in two tools and as a swallowed null in the
    // tier check - read as "not on the free plan".
    expect(relayHttpBase("wss://relay.todocko.cz")).toBe("https://relay.todocko.cz");
    expect(relayHttpBase("ws://localhost")).toBe("http://localhost");
  });

  it("strips the container ports, which are not reachable behind the proxy", () => {
    expect(relayHttpBase("https://relay.todocko.cz:4000")).toBe("https://relay.todocko.cz");
    expect(relayHttpBase("wss://relay.todocko.cz:4001/")).toBe("https://relay.todocko.cz");
  });

  it("strips a trailing slash so paths do not double up", () => {
    expect(relayHttpBase("https://relay.todocko.cz/")).toBe("https://relay.todocko.cz");
  });

  it("falls back to production when the variable is unset or blank", () => {
    expect(relayHttpBase(undefined)).toBe("https://relay.todocko.cz");
    expect(relayHttpBase("")).toBe("https://relay.todocko.cz");
  });

  it("leaves a port that is not a container port alone", () => {
    expect(relayHttpBase("http://localhost:5173")).toBe("http://localhost:5173");
  });
})

describe("assertRequiredArgs (TODO-292)", () => {
  const schema = {
    required: ["id"],
    properties: { id: {}, name: {}, status: {} },
  };

  it("passes a call that supplies the required argument", () => {
    expect(() => assertRequiredArgs("td_update_task", { id: "abc", status: "done" }, schema)).not.toThrow();
  });

  it("rejects the mistake that started this: taskId where id was wanted", () => {
    // The real call. It used to return success and create an empty task row,
    // because Evolu turns an unknown id into an insert.
    expect(() => assertRequiredArgs("td_update_task", { taskId: "abc", status: "done" }, schema))
      .toThrow(/missing required argument\(s\): id/);
  });

  it("names the stray argument, since the failure is usually a near-miss", () => {
    let message = "";
    try {
      assertRequiredArgs("td_update_task", { taskId: "abc" }, schema);
    } catch (e) {
      message = (e as Error).message;
    }
    // Wording changed in TODO-297, when the stray became a rejection in its own
    // right rather than a hint appended to a missing-argument error. The point
    // of the test is unchanged: the near-miss has to be named.
    expect(message).toContain("unrecognised argument(s): taskId");
    expect(message).toContain("Accepted arguments: id, name, status");
  });

  it("treats undefined, null and empty string as absent", () => {
    for (const value of [undefined, null, ""]) {
      expect(() => assertRequiredArgs("t", { id: value }, schema)).toThrow(/missing required/);
    }
  });

  it("accepts 0 and false, which are present values", () => {
    const numeric = { required: ["durationMinutes"], properties: { durationMinutes: {} } };
    expect(() => assertRequiredArgs("td_add_worklog", { durationMinutes: 0 }, numeric)).not.toThrow();
    const flag = { required: ["isDeleted"], properties: { isDeleted: {} } };
    expect(() => assertRequiredArgs("t", { isDeleted: false }, flag)).not.toThrow();
  });

  it("does nothing for a tool that requires nothing", () => {
    expect(() => assertRequiredArgs("td_list_projects", {}, { properties: {} })).not.toThrow();
    expect(() => assertRequiredArgs("td_list_projects", {}, undefined)).not.toThrow();
  });

  it("reports every missing argument at once, not just the first", () => {
    const multi = { required: ["sharedOwnerId", "ownerSecret", "id"], properties: { sharedOwnerId: {}, ownerSecret: {}, id: {} } };
    expect(() => assertRequiredArgs("td_update_shared_task", { id: "x" }, multi))
      .toThrow(/sharedOwnerId, ownerSecret/);
  });
});

describe("assertRowExists (TODO-292)", () => {
  /**
   * Records the query the guard built, and answers with the given rows that
   * pass its `where` clauses. Filtering matters: a fake that returns every row
   * whatever the query says cannot tell a guard that skips trashed rows from
   * one that does not. (TODO-534)
   */
  function fakeEvolu(rows: Record<string, unknown>[]) {
    const built: { table?: string; wheres: [string, string, unknown][] } = { wheres: [] };
    const db = {
      selectFrom(table: string) {
        built.table = table;
        return db;
      },
      select() {
        return db;
      },
      where(column: string, op: string, value: unknown) {
        built.wheres.push([column, op, value]);
        return db;
      },
      limit() {
        return db;
      },
    };
    return {
      built,
      evolu: {
        createQuery: (build: (d: unknown) => unknown) => build(db),
        loadQuery: async () =>
          rows.filter((row) =>
            built.wheres.every(([column, op, value]) => {
              const cell = row[column] ?? null;
              if (op === "=") return cell === value;
              if (op === "is not") return cell !== value;
              throw new Error(`fakeEvolu does not know the operator ${op}`);
            }),
          ),
      },
    };
  }

  it("passes when the row is there", async () => {
    const { evolu } = fakeEvolu([{ id: "t1" }]);
    await expect(assertRowExists(evolu, "task", "t1", "Task")).resolves.toBeUndefined();
  });

  it("throws instead of letting Evolu insert a new row", async () => {
    const { evolu } = fakeEvolu([]);
    await expect(assertRowExists(evolu, "task", "ghost", "Task")).rejects.toThrow("Task not found: ghost");
  });

  it("does not filter on isDeleted, or restoring from the trash would fail", async () => {
    // td_update_task(isDeleted: false) is how a task comes back; a guard that
    // skipped deleted rows would refuse exactly that call.
    const { built, evolu } = fakeEvolu([{ id: "t1" }]);
    await assertRowExists(evolu, "task", "t1", "Task");
    expect(built.wheres.map((w) => w[0])).toEqual(["id"]);
  });

  it("scopes by owner for shared data, where one instance holds every project", async () => {
    const { built, evolu } = fakeEvolu([{ id: "t1", ownerId: "owner-9" }]);
    await assertRowExists(evolu, "task", "t1", "Task", "owner-9");
    expect(built.table).toBe("task");
    expect(built.wheres).toEqual([
      ["id", "=", "t1"],
      ["ownerId", "=", "owner-9"],
    ]);
  });

  it("refuses a row in another owner's project (TODO-534)", async () => {
    const { evolu } = fakeEvolu([{ id: "t1", ownerId: "owner-1" }]);
    await expect(assertRowExists(evolu, "task", "t1", "Task", "owner-9")).rejects.toThrow("Task not found: t1");
  });

  it("with excludeDeleted, refuses a row in the trash and accepts a live one (TODO-534)", async () => {
    // Attaching a comment to a task in the bin is the same mistake as
    // attaching one to a task that never existed. (TODO-300)
    const trashed = fakeEvolu([{ id: "t1", isDeleted: 1 }]);
    await expect(assertRowExists(trashed.evolu, "task", "t1", "Task", undefined, true)).rejects.toThrow(
      "Task not found: t1",
    );
    // The same row without the flag is still found, which is what restoring
    // from the trash relies on.
    const restoring = fakeEvolu([{ id: "t1", isDeleted: 1 }]);
    await expect(assertRowExists(restoring.evolu, "task", "t1", "Task")).resolves.toBeUndefined();

    const live = fakeEvolu([{ id: "t1", isDeleted: null }]);
    await expect(assertRowExists(live.evolu, "task", "t1", "Task", undefined, true)).resolves.toBeUndefined();
  });

  it("with excludeDeleted, still scopes by owner (TODO-534)", async () => {
    const { evolu } = fakeEvolu([{ id: "t1", ownerId: "owner-1", isDeleted: null }]);
    await expect(assertRowExists(evolu, "task", "t1", "Task", "owner-9", true)).rejects.toThrow("Task not found: t1");
  });
});

describe("judgeSyncFreshness (TODO-294)", () => {
  const T = 1_700_000_000_000;

  it("calls it stale when a local write has been waiting with nothing sent", () => {
    // The incident: MCP wrote locally, nothing left the process for an hour,
    // and the old status still said ok.
    const f = judgeSyncFreshness({
      lastOutgoingAt: T - 60 * 60 * 1000,
      lastIncomingAt: T - 60 * 60 * 1000,
      lastLocalMutationAt: T - 55 * 60 * 1000,
      now: T,
    });
    expect(f.verdict).toBe("stale");
    expect(f.pendingForMs).toBe(55 * 60 * 1000);
    expect(f.reason).toContain("ceka");
  });

  it("is stale when nothing has ever been sent but something was written", () => {
    const f = judgeSyncFreshness({
      lastOutgoingAt: null,
      lastIncomingAt: null,
      lastLocalMutationAt: T - 5 * 60 * 1000,
      now: T,
    });
    expect(f.verdict).toBe("stale");
    expect(f.reason).toContain("zadny ramec");
  });

  it("does not blame silence when nothing is waiting - that is idleness", () => {
    // Quiet with no pending write is the normal state of a tool nobody is
    // using. Reporting that as a fault would make the status unreadable.
    const f = judgeSyncFreshness({
      lastOutgoingAt: T - 3 * 60 * 60 * 1000,
      lastIncomingAt: T - 3 * 60 * 60 * 1000,
      lastLocalMutationAt: T - 4 * 60 * 60 * 1000,
      now: T,
    });
    expect(f.verdict).toBe("idle");
  });

  it("accepts a write that is younger than the threshold", () => {
    const f = judgeSyncFreshness({
      lastOutgoingAt: T - 90_000,
      lastIncomingAt: null,
      lastLocalMutationAt: T - 5_000,
      now: T,
    });
    expect(f.verdict).toBe("ok");
  });

  it("is ok when the write went out after it happened", () => {
    const f = judgeSyncFreshness({
      lastOutgoingAt: T - 1_000,
      lastIncomingAt: T - 900,
      lastLocalMutationAt: T - 2_000,
      now: T,
    });
    expect(f.verdict).toBe("ok");
    expect(f.pendingForMs).toBeNull();
  });

  it("reports never-synced on a fresh process that has done nothing", () => {
    const f = judgeSyncFreshness({
      lastOutgoingAt: null, lastIncomingAt: null, lastLocalMutationAt: null, now: T,
    });
    expect(f.verdict).toBe("never-synced");
  });

  it("counts an incoming frame as traffic, not just outgoing", () => {
    const f = judgeSyncFreshness({
      lastOutgoingAt: T - 3 * 60 * 60 * 1000,
      lastIncomingAt: T - 1_000,
      lastLocalMutationAt: null,
      now: T,
    });
    expect(f.verdict).toBe("ok");
    expect(f.quietForMs).toBe(1_000);
  });

  it("honours a caller-supplied threshold", () => {
    const input = {
      lastOutgoingAt: T - 30_000, lastIncomingAt: null,
      lastLocalMutationAt: T - 20_000, now: T,
    };
    expect(judgeSyncFreshness(input).verdict).toBe("ok");
    expect(judgeSyncFreshness({ ...input, staleAfterMs: 10_000 }).verdict).toBe("stale");
  });
});

describe("assertRequiredArgs rejects more than a missing id (TODO-297)", () => {
  const schema = {
    properties: {
      projectId: { type: "string" },
      name: { type: "string" },
      status: { type: "string", enum: ["backlog", "todo", "done", "recurring"] },
    },
    required: ["projectId"],
  };

  // An undeclared argument used to be mentioned only when something required
  // was ALSO missing, and otherwise dropped without a word. That is how
  // `isChecked` on the shared checklist tool returned success and wrote an
  // unticked item.
  it("refuses an argument the schema does not declare", () => {
    expect(() => assertRequiredArgs("td_demo", { projectId: "p", isChecked: true }, schema))
      .toThrow(/unrecognised argument\(s\): isChecked/);
  });

  it("refuses a value outside a declared enum, and says what was expected", () => {
    expect(() => assertRequiredArgs("td_demo", { projectId: "p", status: "quarterly" }, schema))
      .toThrow(/invalid value\(s\): status="quarterly".*backlog, todo, done, recurring/);
  });

  it("accepts recurring, which the app treats as a real status", () => {
    expect(() => assertRequiredArgs("td_demo", { projectId: "p", status: "recurring" }, schema))
      .not.toThrow();
  });

  it("leaves an omitted or null optional alone", () => {
    expect(() => assertRequiredArgs("td_demo", { projectId: "p" }, schema)).not.toThrow();
    expect(() => assertRequiredArgs("td_demo", { projectId: "p", status: null }, schema)).not.toThrow();
  });

  it("reports every problem at once rather than one per round trip", () => {
    let message = "";
    try {
      assertRequiredArgs("td_demo", { status: "nope", stray: 1 }, schema);
    } catch (e) {
      message = String((e as Error).message);
    }
    expect(message).toContain("missing required argument(s): projectId");
    expect(message).toContain("unrecognised argument(s): stray");
    expect(message).toContain('invalid value(s): status="nope"');
  });

  it("says nothing when the call is clean", () => {
    expect(() => assertRequiredArgs("td_demo", { projectId: "p", name: "x", status: "done" }, schema))
      .not.toThrow();
  });
});

describe("isSocketUnanswered (TODO-295)", () => {
  const TIMEOUT = 70_000;

  it("is patient while pongs keep arriving", () => {
    expect(isSocketUnanswered(1_000_000, 1_000_000, TIMEOUT)).toBe(false);
    expect(isSocketUnanswered(1_000_000, 1_069_999, TIMEOUT)).toBe(false);
  });

  it("gives up once the timeout is passed", () => {
    expect(isSocketUnanswered(1_000_000, 1_070_001, TIMEOUT)).toBe(true);
  });

  it("does not fire exactly on the boundary, so one late pong is forgiven", () => {
    expect(isSocketUnanswered(1_000_000, 1_070_000, TIMEOUT)).toBe(false);
  });

  it("ignores a clock that jumped backwards", () => {
    // A suspended laptop or an NTP correction must not look like a dead peer.
    expect(isSocketUnanswered(2_000_000, 1_000_000, TIMEOUT)).toBe(false);
  });

  it("allows two pings' worth of silence at the shipped settings", () => {
    // 30s interval, 70s timeout: one lost pong cannot tear down a live socket.
    const PING = 30_000;
    expect(isSocketUnanswered(0, PING, TIMEOUT)).toBe(false);
    expect(isSocketUnanswered(0, PING * 2, TIMEOUT)).toBe(false);
    expect(isSocketUnanswered(0, PING * 3, TIMEOUT)).toBe(true);
  });
});

/**
 * A stalled Evolu dbWorker never answers, so a `loadQuery` awaiting it never
 * settles. 101 of the 121 call sites went straight at `evolu.loadQuery`, so a
 * stall showed up as a tool that returned nothing at all until the MCP client
 * gave up 1800s later, while the 20 wrapped ones failed in 15s. Same fault,
 * two symptoms. Wrapping the instance puts the bound on all of them at once.
 * (TODO-316)
 */
describe("loadQueryWithTimeout", () => {
  it("rejects rather than hanging when the worker never answers", async () => {
    const neverAnswers = () => new Promise<unknown>(() => {});
    await expect(loadQueryWithTimeout(neverAnswers, "q", 20)).rejects.toThrow(/timed out after 20ms/);
  });

  it("passes the rows through untouched when the worker does answer", async () => {
    const rows = [{ id: "a" }];
    await expect(loadQueryWithTimeout(async () => rows, "q", 20)).resolves.toBe(rows);
  });

  it("passes the query to the underlying load", async () => {
    let seen: unknown = null;
    await loadQueryWithTimeout(async (q) => { seen = q; return []; }, "the-query", 20);
    expect(seen).toBe("the-query");
  });

  it("propagates a real error instead of turning it into a timeout", async () => {
    const boom = async () => { throw new Error("kaboom"); };
    await expect(loadQueryWithTimeout(boom, "q", 20)).rejects.toThrow(/kaboom/);
  });

  it("clears the timer once the query answers, so it holds nothing open", async () => {
    vi.useFakeTimers();
    try {
      await loadQueryWithTimeout(async () => [], "q", 15000);
      // The old safeLoadQuery never cleared this, so every call kept a 15s
      // timer (and its reject closure) alive after it was already answered.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("withLoadQueryTimeout", () => {
  it("bounds loadQuery on the instance every call site shares", async () => {
    const instance = {
      createQuery: (b: unknown) => b,
      loadQuery: (_q: unknown) => new Promise<unknown>(() => {}),
    };
    const wrapped = withLoadQueryTimeout(instance, 20);
    await expect(wrapped.loadQuery("q")).rejects.toThrow(/timed out after 20ms/);
  });

  it("leaves createQuery alone", () => {
    const createQuery = (b: unknown) => b;
    const wrapped = withLoadQueryTimeout({ createQuery, loadQuery: async (_q: unknown) => [] }, 20);
    expect(wrapped.createQuery).toBe(createQuery);
  });

  it("still returns rows from a healthy instance", async () => {
    const rows = [{ id: "a" }];
    const wrapped = withLoadQueryTimeout({ createQuery: (b: unknown) => b, loadQuery: async (_q: unknown) => rows }, 20);
    await expect(wrapped.loadQuery("q")).resolves.toBe(rows);
  });
});

/**
 * A dbWorker that dies at runtime leaves the instance answering nothing. The
 * timeout added in TODO-316 bounds the wait, but 15s of waiting per call, with
 * no reason given, is still the wrong answer when the cause is already known.
 * (TODO-317)
 */
describe("withLoadQueryTimeout fatal reason", () => {
  it("fails immediately, without waiting out the timeout, once the worker is known dead", async () => {
    const started = Date.now();
    const wrapped = withLoadQueryTimeout(
      { createQuery: (b: unknown) => b, loadQuery: (_q: unknown) => new Promise<unknown>(() => {}) },
      5000,
      () => "dbWorker died: boom",
    );
    await expect(wrapped.loadQuery("q")).rejects.toThrow(/dbWorker died: boom/);
    // The point of the change: not "eventually", but "now".
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does not interfere while the worker is healthy", async () => {
    const rows = [{ id: "a" }];
    const wrapped = withLoadQueryTimeout(
      { createQuery: (b: unknown) => b, loadQuery: async (_q: unknown) => rows },
      20,
      () => null,
    );
    await expect(wrapped.loadQuery("q")).resolves.toBe(rows);
  });

  it("is checked per call, so an instance that dies later starts failing fast", async () => {
    let reason: string | null = null;
    const wrapped = withLoadQueryTimeout(
      { createQuery: (b: unknown) => b, loadQuery: async (_q: unknown) => [] },
      20,
      () => reason,
    );
    await expect(wrapped.loadQuery("q")).resolves.toEqual([]);
    reason = "dbWorker died: later";
    await expect(wrapped.loadQuery("q")).rejects.toThrow(/later/);
  });
});

/**
 * Evolu does not hand `reportDefect` an Error. It hands it a panic envelope,
 * measured as `{ type, reason }` on 8.9.0, and the reason can itself wrap the
 * real cause. `String(reported)` on that yields "[object Object]", which is
 * how a diagnostic meant to explain a dead worker would have explained
 * nothing. (TODO-317)
 */
describe("describeDefect", () => {
  it("uses the message when handed a plain Error", () => {
    expect(describeDefect(new Error("boom"))).toBe("boom");
  });

  it("digs the cause out of Evolu's panic envelope", () => {
    const reported = { type: "AbortError", reason: new Error("table evolu_version already exists") };
    expect(describeDefect(reported)).toMatch(/table evolu_version already exists/);
  });

  it("keeps the envelope type as context, not just the inner message", () => {
    const reported = { type: "AbortError", reason: new Error("inner") };
    expect(describeDefect(reported)).toMatch(/AbortError/);
  });

  it("follows a nested defect, which is where the SqliteError actually sat", () => {
    const reported = { type: "PanicAbortReason", reason: { defect: new Error("SqliteError: disk I/O error") } };
    expect(describeDefect(reported)).toMatch(/disk I\/O error/);
  });

  it("never answers [object Object]", () => {
    expect(describeDefect({ type: "X", reason: { odd: { shape: 1 } } })).not.toMatch(/\[object Object\]/);
  });

  it("passes a string through", () => {
    expect(describeDefect("plain reason")).toBe("plain reason");
  });

  it("survives null and undefined", () => {
    expect(describeDefect(null)).toBeTruthy();
    expect(describeDefect(undefined)).toBeTruthy();
  });

  it("does not blow up on a circular object", () => {
    const a: Record<string, unknown> = { type: "X" };
    a.reason = a;
    expect(() => describeDefect(a)).not.toThrow();
  });
});

/**
 * A project that has been shared owns its data in the shared instance. The
 * personal tools wrote there anyway, because routing was decided by which tool
 * the caller picked, not by the project: `createTask` took a projectId and
 * inserted it locally without ever asking whether that project was shared.
 *
 * The result was the same task twice, in two instances, drifting apart: on
 * 2026-09-14 GRDN-1 was `todo` personally and `backlog` in the shared copy,
 * and MISC-4 was `backlog` personally while the shared one sat in the trash.
 * The app reads the shared side, so the user saw one thing and the tools
 * reported another. (TODO-318)
 */
describe("assertNotSharedProject", () => {
  const refs = [
    { projectId: "Owft2v5NpIVvCnGmlLcJAw", code: "MISC", name: "Ostatní" },
    { projectId: "WXWhBicgLkTZCL44PiqDhQ", code: "GRDN", name: "Garden" },
  ];

  it("refuses a personal write aimed at a shared project", () => {
    expect(() => assertNotSharedProject("Owft2v5NpIVvCnGmlLcJAw", refs, "td_create_task"))
      .toThrow(/shared project/i);
  });

  it("names the tool to use instead, so the caller is not left guessing", () => {
    expect(() => assertNotSharedProject("Owft2v5NpIVvCnGmlLcJAw", refs, "td_create_task"))
      .toThrow(/td_create_shared_task/);
  });

  it("names the project, because the id alone means nothing to a reader", () => {
    expect(() => assertNotSharedProject("WXWhBicgLkTZCL44PiqDhQ", refs, "td_update_task"))
      .toThrow(/GRDN|Garden/);
  });

  it("lets a genuinely personal project through", () => {
    expect(() => assertNotSharedProject("jE06J8PTXO-CU2Au15T2pw", refs, "td_create_task")).not.toThrow();
  });

  it("does nothing when there are no shared projects at all", () => {
    expect(() => assertNotSharedProject("anything", [], "td_create_task")).not.toThrow();
  });

  it("ignores a missing projectId rather than inventing a failure", () => {
    expect(() => assertNotSharedProject(null, refs, "td_update_task")).not.toThrow();
    expect(() => assertNotSharedProject(undefined, refs, "td_update_task")).not.toThrow();
  });

  it("maps every personal task tool to its shared counterpart", () => {
    expect(sharedCounterpartTool("td_create_task")).toBe("td_create_shared_task");
    expect(sharedCounterpartTool("td_update_task")).toBe("td_update_shared_task");
    expect(sharedCounterpartTool("td_bulk_update_tasks")).toBe("td_bulk_update_shared_tasks");
  });

  it("falls back to a generic hint for a tool with no mapping", () => {
    expect(sharedCounterpartTool("td_something_else")).toMatch(/shared/i);
  });
});

describe("assertArgTypes (TODO-441)", () => {
  const schema = {
    properties: {
      id: { type: "string", description: "Task ID" },
      isBlocked: { type: "boolean", description: "Blocked flag" },
      durationMinutes: { type: "number", description: "Minutes" },
      taskIds: { type: "array", items: { type: "string" }, description: "IDs" },
      wipLimit: { type: ["number", "null"], description: "WIP limit" },
      deadline: { type: "string", description: "Deadline in ISO format (e.g., '2024-12-31')" },
      scheduledDate: { type: "string", description: "Scheduled date (YYYY-MM-DD)" },
      completedAt: { type: "string", description: "ISO timestamp for when the task was completed" },
      from: { type: "string", description: "Only entries on/after this ISO date/datetime" },
      name: { type: "string", description: "Task name" },
    },
  };

  it("rejects the string that started this: isBlocked: \"false\"", () => {
    // A non-empty string is truthy, so this used to store TRUE - the call that
    // was meant to unblock the task blocked it, and reported success.
    expect(() => assertArgTypes("td_update_task", { isBlocked: "false" }, schema))
      .toThrow(/isBlocked must be boolean/);
    expect(() => assertArgTypes("td_update_task", { isBlocked: false }, schema)).not.toThrow();
  });

  it("checks numbers and arrays against what the schema declares", () => {
    expect(() => assertArgTypes("td_add_worklog", { durationMinutes: "30" }, schema))
      .toThrow(/durationMinutes must be number/);
    expect(() => assertArgTypes("td_bulk_update_tasks", { taskIds: "a,b" }, schema))
      .toThrow(/taskIds must be array/);
    expect(() => assertArgTypes("td_bulk_update_tasks", { taskIds: ["a", 2] }, schema))
      .toThrow(/taskIds\[1\] must be string/);
    expect(() => assertArgTypes("t", { taskIds: ["a", "b"], durationMinutes: 30 }, schema)).not.toThrow();
  });

  it("honours a union type and does not reject NaN as a number by accident", () => {
    expect(() => assertArgTypes("td_update_kanban_column", { wipLimit: 3 }, schema)).not.toThrow();
    expect(() => assertArgTypes("td_update_kanban_column", { wipLimit: null }, schema)).not.toThrow();
    expect(() => assertArgTypes("td_update_kanban_column", { wipLimit: "3" }, schema))
      .toThrow(/wipLimit must be number or null/);
  });

  it("accepts null for any argument, which is how updates clear a field", () => {
    expect(() => assertArgTypes("td_update_task", { deadline: null, isBlocked: null }, schema)).not.toThrow();
  });

  it("rejects the other half of it: deadline: \"zitra\"", () => {
    // Stored verbatim before, where no view can read it and nothing reports it.
    expect(() => assertArgTypes("td_update_task", { deadline: "zitra" }, schema))
      .toThrow(/deadline.*not a valid date.*YYYY-MM-DD/);
    expect(() => assertArgTypes("td_update_task", { deadline: "2026-10-08" }, schema)).not.toThrow();
  });

  it("rejects a date that has the right shape but does not exist", () => {
    expect(() => assertArgTypes("t", { scheduledDate: "2026-02-31" }, schema)).toThrow(/not a valid date/);
    expect(() => assertArgTypes("t", { scheduledDate: "2026-13-01" }, schema)).toThrow(/not a valid date/);
  });

  it("takes a time only where the schema says datetime", () => {
    expect(() => assertArgTypes("t", { completedAt: "2026-10-08T11:30:00Z" }, schema)).not.toThrow();
    expect(() => assertArgTypes("t", { completedAt: "2026-10-08" }, schema)).not.toThrow();
    expect(() => assertArgTypes("t", { from: "2026-10-08T11:30:00Z" }, schema)).not.toThrow();
    // A date-only field keeps its format, so the column holds one shape.
    expect(() => assertArgTypes("t", { scheduledDate: "2026-10-08T11:30:00Z" }, schema)).toThrow(/not a valid date/);
  });

  it("leaves ordinary strings alone, dates are decided by the schema", () => {
    expect(() => assertArgTypes("t", { name: "zitra", id: "abc" }, schema)).not.toThrow();
  });

  it("ignores arguments the schema does not declare, which is the other guard's job", () => {
    expect(() => assertArgTypes("t", { somethingElse: 1 }, schema)).not.toThrow();
    expect(() => assertArgTypes("t", { id: "x" }, undefined)).not.toThrow();
  });

  it("reports every problem at once", () => {
    let message = "";
    try {
      assertArgTypes("td_update_task", { isBlocked: "false", deadline: "zitra" }, schema);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("isBlocked");
    expect(message).toContain("deadline");
  });
});

describe("real tool schemas are validated by it (TODO-441)", () => {
  it("rejects isBlocked and deadline on the real td_update_task", async () => {
    const { tools } = await import("./index.js");
    const schema = tools.find((t) => t.name === "td_update_task")?.inputSchema as never;
    expect(() => assertArgTypes("td_update_task", { isBlocked: "false" }, schema)).toThrow(/isBlocked/);
    expect(() => assertArgTypes("td_update_task", { deadline: "zitra" }, schema)).toThrow(/deadline/);
    expect(() => assertArgTypes("td_update_task", { id: "x", deadline: "2026-10-08", isBlocked: true }, schema))
      .not.toThrow();
  });

  it("rejects a bad loggedAt on the shared worklog tool too", async () => {
    const { tools } = await import("./index.js");
    const schema = tools.find((t) => t.name === "td_add_shared_worklog")?.inputSchema as never;
    expect(() => assertArgTypes("td_add_shared_worklog", { loggedAt: "vcera" }, schema)).toThrow(/loggedAt/);
  });
});

describe("resolveCompletedAt", () => {
  const now = () => "2026-11-05T10:00:00.000Z";

  it("leaves the column alone when the status did not change", () => {
    expect(resolveCompletedAt({ status: "done", previousStatus: "done" }, now)).toBeUndefined();
  });

  // This is the one that mattered: MCP rewrote completedAt on every status
  // write, so sending `done` twice moved the completion time. (TODO-112)
  it("does not move a completion time by re-sending the same status", () => {
    expect(resolveCompletedAt({ status: "done", previousStatus: "done" }, now)).toBeUndefined();
    expect(resolveCompletedAt({ status: "todo", previousStatus: "todo" }, now)).toBeUndefined();
  });

  it("stamps a task entering done", () => {
    expect(resolveCompletedAt({ status: "done", previousStatus: "todo" }, now)).toBe(now());
  });

  it("clears it for a task leaving done", () => {
    expect(resolveCompletedAt({ status: "todo", previousStatus: "done" }, now)).toBeNull();
  });

  it("leaves it alone for a move between two statuses that are not done", () => {
    expect(resolveCompletedAt({ status: "in_progress", previousStatus: "todo" }, now)).toBeUndefined();
  });

  it("leaves it alone without a previous status, which is the safe direction", () => {
    expect(resolveCompletedAt({ status: "done" }, now)).toBeUndefined();
    expect(resolveCompletedAt({ status: "done", previousStatus: null }, now)).toBeUndefined();
  });

  it("writes nothing when no status was sent at all", () => {
    expect(resolveCompletedAt({ previousStatus: "todo" }, now)).toBeUndefined();
  });

  it("lets an explicit value win, including null", () => {
    expect(resolveCompletedAt({ status: "todo", previousStatus: "todo", completedAt: "2026-01-01" }, now)).toBe("2026-01-01");
    expect(resolveCompletedAt({ status: "done", previousStatus: "todo", completedAt: null }, now)).toBeNull();
  });
});

describe("effectiveCreatedAt", () => {
  it("prefers the date a restored backup kept", () => {
    expect(effectiveCreatedAt({ createdAt: "2026-11-01", originalCreatedAt: "2025-02-03" })).toBe("2025-02-03");
  });

  it("falls back to the system date", () => {
    expect(effectiveCreatedAt({ createdAt: "2026-11-01" })).toBe("2026-11-01");
    expect(effectiveCreatedAt({ createdAt: "2026-11-01", originalCreatedAt: null })).toBe("2026-11-01");
    expect(effectiveCreatedAt({ createdAt: "2026-11-01", originalCreatedAt: "" })).toBe("2026-11-01");
  });

  it("answers null rather than a non-date", () => {
    expect(effectiveCreatedAt({})).toBeNull();
    expect(effectiveCreatedAt({ createdAt: 17 })).toBeNull();
  });
});

describe("MAX_RICH_TEXT_LENGTH", () => {
  // Spelled out because Evolu's maxLength brands the type with the number and
  // needs a literal. If Evolu's mutation limit moves, this is where it shows.
  it("is the number Evolu's own limit implies", () => {
    expect(MAX_RICH_TEXT_LENGTH).toBe(richTextLimitFromEvolu());
  });

  it("is the app's limit, not the old flat 10 000", () => {
    expect(MAX_RICH_TEXT_LENGTH).toBe(200_000);
  });
});

describe("classifyUnreachableRelay", () => {
  it("calls it blocked when the relay answers over HTTPS but not over a socket", () => {
    expect(classifyUnreachableRelay(true)).toBe("relay-blocked");
  });

  it("calls it no-relay when nothing answers at all", () => {
    expect(classifyUnreachableRelay(false)).toBe("no-relay");
  });
});

describe("contentField", () => {
  it("gives only the length by default, so a listing stays an index", () => {
    expect(contentField("ahoj", undefined)).toEqual({ contentLength: 4 });
    expect(contentField("ahoj", false)).toEqual({ contentLength: 4 });
  });

  it("gives the text when it is asked for", () => {
    expect(contentField("ahoj", true)).toEqual({ content: "ahoj", contentLength: 4 });
  });

  it("counts an absent text as zero rather than hiding the field", () => {
    expect(contentField(null, false)).toEqual({ contentLength: 0 });
    expect(contentField(null, true)).toEqual({ content: null, contentLength: 0 });
  });
});

/**
 * Attachment ceilings follow the plan, not one flat number. (TODO-524)
 *
 * The flat 25 MB stayed as the memory guard; this is the app's table on top
 * of it, including the rule that an unread tier must not act like free.
 */
describe("tierAttachmentRefusal", () => {
  /** base64 of roughly `bytes` of content. */
  const payload = (bytes: number) => "A".repeat(Math.ceil((bytes * 4) / 3));

  it("mirrors the app's table", () => {
    expect(getTierLimits("free").maxAttachmentSizeBytes).toBe(100 * 1024);
    expect(getTierLimits(null).maxAttachmentSizeBytes).toBe(100 * 1024);
    expect(getTierLimits("pro").maxAttachmentSizeBytes).toBe(500 * 1024);
    expect(getTierLimits("personal").maxAttachmentSizeBytes).toBe(500 * 1024);
    expect(getTierLimits("enterprise").maxAttachmentSizeBytes).toBe(2 * 1024 * 1024);
    expect(getTierLimits("admin").maxAttachmentSizeBytes).toBe(2 * 1024 * 1024);
    expect(getTierLimits("free").maxAttachments).toBe(3);
    expect(getTierLimits("enterprise").maxAttachments).toBe(10);
  });

  it("refuses a file the plan does not allow", () => {
    expect(tierAttachmentRefusal(payload(200 * 1024), "free", 0, true)).toMatch(/too large for this plan/);
  });

  it("lets the same file through on a bigger plan", () => {
    expect(tierAttachmentRefusal(payload(200 * 1024), "pro", 0, true)).toBeNull();
  });

  it("refuses one attachment too many", () => {
    expect(tierAttachmentRefusal(payload(1024), "free", 3, true)).toMatch(/already has 3 attachments/);
    expect(tierAttachmentRefusal(payload(1024), "free", 2, true)).toBeNull();
  });

  it("says nothing when the tier could not be read, because that is not a downgrade", () => {
    expect(tierAttachmentRefusal(payload(5 * 1024 * 1024), undefined, 99, false)).toBeNull();
  });
});
