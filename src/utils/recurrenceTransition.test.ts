import { describe, it, expect, vi, afterEach } from "vitest";
import { onMarkedDone, applyDoneOutcome, type RecurrenceFields } from "./recurrenceTransition.js";

/**
 * Closing a recurring task brings it back (TODO-420).
 *
 * MCP used to write `status: "done"` and stop, so a recurring task closed
 * through it never came back: no date moved, nothing returned, nothing said.
 */
const TODAY = new Date(2026, 9, 8, 12, 0, 0);
afterEach(() => vi.useRealTimers());

function task(over: Partial<RecurrenceFields> = {}): RecurrenceFields {
  return {
    recurrenceType: "monthly",
    recurrenceInterval: 1,
    recurrenceEndDate: null,
    recurrenceDay: 7,
    deadline: "2026-10-07",
    ...over,
  };
}

describe("what done means for a recurring task", () => {
  it("a monthly task closed on its date comes back next month", () => {
    vi.useFakeTimers();
    vi.setSystemTime(TODAY);
    // This is the audit task itself: closed on 7 October, due again 7 November.
    expect(onMarkedDone(task())).toEqual({ kind: "reset", nextDeadline: "2026-11-07" });
  });

  it("a task without recurrence just stays done", () => {
    expect(onMarkedDone(task({ recurrenceType: null }))).toEqual({ kind: "not-recurring" });
  });

  it("an empty recurrence type is no recurrence", () => {
    expect(onMarkedDone(task({ recurrenceType: "" }))).toEqual({ kind: "not-recurring" });
  });

  it("an ended recurrence stays done, as in the app", () => {
    vi.useFakeTimers();
    vi.setSystemTime(TODAY);
    expect(onMarkedDone(task({ recurrenceEndDate: "2026-10-01" }))).toEqual({ kind: "expired" });
  });
});

describe("what gets written", () => {
  it("a reset writes the settled state the app writes after its 1.5 s", () => {
    const updates: Record<string, unknown> = { id: "t", status: "done", completedAt: "x" };
    applyDoneOutcome(updates, { kind: "reset", nextDeadline: "2026-11-07" });

    expect(updates).toEqual({
      id: "t",
      status: "recurring",
      deadline: "2026-11-07",
      scheduledDate: "2026-11-07",
      completedAt: null,
    });
  });

  // It used to add previousStatus: "done" here. `task` has no such column, so
  // Evolu accepted the mutation and dropped the value; selecting it afterwards
  // fails. Measured in TODO-112, round XI.
  it("writes nothing the task table has no column for", () => {
    const updates: Record<string, unknown> = { status: "done" };
    applyDoneOutcome(updates, { kind: "reset", nextDeadline: "2026-11-07" });

    expect(updates.previousStatus).toBeUndefined();
    expect(updates.status).toBe("recurring");
  });

  it("anything but a reset leaves the update untouched", () => {
    for (const outcome of [{ kind: "not-recurring" as const }, { kind: "expired" as const }]) {
      const updates: Record<string, unknown> = { status: "done", completedAt: "x" };
      applyDoneOutcome(updates, outcome);
      expect(updates).toEqual({ status: "done", completedAt: "x" });
    }
  });
});

describe("konec opakování (TODO-506)", () => {
  it("poslední kolo nezačne další, když by termín padl za konec", () => {
    // Situace z hlášení u OXY-3: měsíční opakování, termín 6. 12., konec
    // 7. 12., odškrtnuto 4. 12. Dnešek je před koncem, ale další kolo by
    // vyšlo na 6. 1., tedy měsíc za limitem.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 4));
    try {
      expect(
        onMarkedDone({
          recurrenceType: "monthly",
          recurrenceInterval: 1,
          recurrenceDay: 6,
          recurrenceEndDate: "2026-12-07",
          deadline: "2026-12-06",
        }),
      ).toEqual({ kind: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("kolo, které se do okna ještě vejde, proběhne", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 4));
    try {
      expect(
        onMarkedDone({
          recurrenceType: "monthly",
          recurrenceInterval: 1,
          recurrenceDay: 6,
          recurrenceEndDate: "2026-12-31",
          deadline: "2026-11-06",
        }),
      ).toEqual({ kind: "reset", nextDeadline: "2026-12-06" });
    } finally {
      vi.useRealTimers();
    }
  });
});
