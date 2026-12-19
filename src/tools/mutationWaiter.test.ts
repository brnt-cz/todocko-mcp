import { describe, it, expect, vi } from "vitest";

// helpers.js pulls in ../evolu.js, whose module-level init opens Evolu. The
// waiter only needs the two counters from it.
vi.mock("../evolu.js", () => ({
  getSyncHealth: () => ({}),
  trackMutationError: () => {},
  trackMutationSuccess: () => {},
}));

const { createMutationWaiter } = await import("./helpers.js");

/**
 * One waiter is shared by several writes: a task and its cascade, an
 * attachment and its chunks. The first callback settles the wait, so a
 * refusal that arrives after a success must still fail the tool. (TODO-534)
 */
describe("createMutationWaiter with several writes", () => {
  it("fails when a later write is refused after an earlier one succeeded", async () => {
    vi.useFakeTimers();
    try {
      const waiter = createMutationWaiter();
      waiter.onSuccess();
      const done = waiter.waitForSync();
      const caught = done.catch((e: Error) => e);
      // The refusal lands while the tool waits for the network round-trip.
      await vi.advanceTimersByTimeAsync(1);
      waiter.onError({ type: "SqliteError" });
      await vi.runAllTimersAsync();
      const result = await caught;
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toMatch(/not stored: SqliteError/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("succeeds when every write succeeded", async () => {
    vi.useFakeTimers();
    try {
      const waiter = createMutationWaiter();
      waiter.onSuccess();
      waiter.onSuccess();
      const done = waiter.waitForSync();
      await vi.runAllTimersAsync();
      await expect(done).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
