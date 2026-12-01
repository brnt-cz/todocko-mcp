import { describe, expect, it, beforeEach } from "vitest";
import {
  classifyFreshness,
  missingMessages,
  incompleteCopyMessage,
  assertCopyCanNumberTasks,
  __resetCopyFreshnessForTests,
  fetchRelayMessageCount,
  localMessageCount,
  RELAY_USAGE_TIMEOUT_MS,
} from "./syncFreshness.js";

/**
 * Numbering a task from an incomplete copy (TODO-373).
 *
 * `td_create_task` derives the next code from the highest one it can see, which
 * is a write nobody can undo. On 2026-09-23 the copy did not hold TODO-360 to
 * TODO-367 and the server produced TODO-353 through 359; two hours later the
 * same file had them and carried on from 368. Nothing broke only because those
 * numbers happened to be free.
 *
 * Measured against the live relay while this was written: 81 130 messages
 * locally, 81 130 on the relay, so the two counts really are comparable.
 */

describe("classifyFreshness", () => {
  it("is caught up when everything the relay reported is here", () => {
    expect(classifyFreshness({ local: 100, remote: 100 })).toBe("caught-up");
  });

  it("is caught up when the local side is ahead, which this process causes", () => {
    // The relay figure is a snapshot; writing here puts us past it.
    expect(classifyFreshness({ local: 101, remote: 100 })).toBe("caught-up");
  });

  it("is behind while messages are missing", () => {
    expect(classifyFreshness({ local: 40, remote: 100 })).toBe("behind");
    expect(missingMessages({ local: 40, remote: 100 })).toBe(60);
  });

  it("reports no gap unless it is actually behind", () => {
    expect(missingMessages({ local: 100, remote: 100 })).toBeNull();
    expect(missingMessages({ local: 5, remote: null })).toBeNull();
  });

  it("is unknown when either side could not be read", () => {
    // Never "caught up": treating an unanswered relay as zero would declare
    // every network hiccup complete, which is the failure being prevented.
    expect(classifyFreshness({ local: 100, remote: null })).toBe("unknown");
    expect(classifyFreshness({ local: null, remote: 100 })).toBe("unknown");
    expect(classifyFreshness({ local: null, remote: null })).toBe("unknown");
    expect(classifyFreshness({ local: Number.NaN, remote: 10 })).toBe("unknown");
  });
});

describe("incompleteCopyMessage", () => {
  it("says it is a wait, not a defect, and names the gap", () => {
    const msg = incompleteCopyMessage(14);
    expect(msg).toContain("Chybí 14 zpráv");
    expect(msg).toContain("TODO-373");
  });

  it("leaves the gap out when it is not known", () => {
    expect(incompleteCopyMessage(null)).not.toContain("Chybí");
  });
});

describe("assertCopyCanNumberTasks", () => {
  const evolu = {
    createQuery: () => ({}),
    loadQuery: async () => [{ count: 40 }],
  } as never;

  beforeEach(() => __resetCopyFreshnessForTests());

  it("refuses while the copy is behind", async () => {
    await expect(
      assertCopyCanNumberTasks({
        evolu,
        ownerId: "owner-1",
        mnemonic: "x",
        fetchRemote: async () => 100,
      }),
    ).rejects.toThrow(/Chybí 60 zpráv/);
  });

  it("allows numbering once the copy has caught up", async () => {
    await expect(
      assertCopyCanNumberTasks({ evolu, ownerId: "owner-1", mnemonic: "x", fetchRemote: async () => 40 }),
    ).resolves.toBeUndefined();
  });

  it("does not ask the relay again once it has seen a complete copy", async () => {
    let asked = 0;
    const fetchRemote = async () => {
      asked++;
      return 40;
    };
    await assertCopyCanNumberTasks({ evolu, ownerId: "o", mnemonic: "x", fetchRemote });
    await assertCopyCanNumberTasks({ evolu, ownerId: "o", mnemonic: "x", fetchRemote });
    expect(asked).toBe(1);
  });

  it("lets the write through when the relay cannot be asked", async () => {
    // Deliberate. Refusing here would be easy to call safe, but the relay is
    // unreachable in exactly the situations a local-first tool has to keep
    // working. The gap being closed is a reachable relay and a copy behind it.
    await expect(
      assertCopyCanNumberTasks({ evolu, ownerId: "o", mnemonic: "x", fetchRemote: async () => null }),
    ).resolves.toBeUndefined();
  });

  it("does nothing without an owner or a mnemonic, rather than blocking", async () => {
    await expect(
      assertCopyCanNumberTasks({ evolu, ownerId: null, mnemonic: "x", fetchRemote: async () => 100 }),
    ).resolves.toBeUndefined();
  });
});

describe("fetchRelayMessageCount has a bound (TODO-441)", () => {
  // A 24-word mnemonic is not needed: signOwnerRequest is reached only after
  // the fetch is built, and the fake fetch below answers before that matters.
  const MNEMONIC = "abandon ".repeat(23) + "art";

  it("passes an abort signal, so a relay that never answers cannot hang a create", async () => {
    // This fetch had no timeout and sits in front of every td_create_task: a
    // relay that accepts the connection and stays silent held task creation
    // for as long as the MCP client waits, which is 1800s.
    let seen: RequestInit | undefined;
    const fetchSpy = (async (_url: string, init?: RequestInit) => {
      seen = init;
      return { ok: true, json: async () => ({ messageCount: 7 }) } as unknown as Response;
    }) as unknown as typeof globalThis.fetch;

    const count = await fetchRelayMessageCount("owner-1", MNEMONIC, {
      fetch: fetchSpy,
      baseUrl: "https://relay.example",
    });
    expect(count).toBe(7);
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  it("reads an aborted request as unknown, not as zero", async () => {
    // Null is "do not know": a caller treating it as zero would conclude the
    // copy is complete on every hiccup, which is what this guard prevents.
    const fetchSpy = (async () => {
      throw new DOMException("The operation was aborted", "TimeoutError");
    }) as unknown as typeof globalThis.fetch;

    await expect(
      fetchRelayMessageCount("owner-1", MNEMONIC, { fetch: fetchSpy, baseUrl: "https://relay.example" }),
    ).resolves.toBeNull();
  });

  it("keeps the bound in step with the tier check", () => {
    expect(RELAY_USAGE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(RELAY_USAGE_TIMEOUT_MS).toBeLessThanOrEqual(5000);
  });
});

describe("kopie se poměřuje s ownerem účtu, ne se skupinou (TODO-496)", () => {
  const MNEMONIC = "abandon ".repeat(23) + "art";

  /**
   * Relay od TODO-457 vrací v `messageCount` součet za celou skupinu účtu,
   * tedy včetně shardů s obsahem příloh. Do téhle databáze se shardy
   * nestahují, takže proti skupinovému číslu je kopie „pozadu" navždy, a tenhle
   * údaj stojí před každým `td_create_task`.
   *
   * Změřeno na produkci 1. 12. 2026: owner účtu 4665 zpráv, shard přílohy
   * jedna, relay odpověděl 4666, lokálně 4665.
   */
  it("čte ownMessageCount, když ho relay posílá", async () => {
    const fetchSpy = (async () =>
      ({
        ok: true,
        json: async () => ({ messageCount: 4666, ownMessageCount: 4665, groupOwnerCount: 2 }),
      }) as unknown as Response) as unknown as typeof globalThis.fetch;

    const remote = await fetchRelayMessageCount("owner-1", MNEMONIC, {
      fetch: fetchSpy,
      baseUrl: "https://relay.example",
    });

    expect(remote).toBe(4665);
    expect(classifyFreshness({ local: 4665, remote })).toBe("caught-up");
    // A takhle to dopadalo předtím: trvalé „pozadu o jednu zprávu".
    expect(classifyFreshness({ local: 4665, remote: 4666 })).toBe("behind");
  });

  it("starší relay bez toho pole je pořád platná odpověď", async () => {
    const fetchSpy = (async () =>
      ({ ok: true, json: async () => ({ messageCount: 81_130 }) }) as unknown as Response) as unknown as typeof globalThis.fetch;

    await expect(
      fetchRelayMessageCount("owner-1", MNEMONIC, { fetch: fetchSpy, baseUrl: "https://relay.example" }),
    ).resolves.toBe(81_130);
  });

  it("nesmyslná hodnota je pořád „nevím“, ne nula", async () => {
    const fetchSpy = (async () =>
      ({
        ok: true,
        json: async () => ({ messageCount: 4666, ownMessageCount: "spousta" }),
      }) as unknown as Response) as unknown as typeof globalThis.fetch;

    await expect(
      fetchRelayMessageCount("owner-1", MNEMONIC, { fetch: fetchSpy, baseUrl: "https://relay.example" }),
    ).resolves.toBeNull();
  });
});

describe("localMessageCount se ptá jen na ownera účtu (TODO-496)", () => {
  /** Kostra Evolu: zachytí, co se do dotazu sváže, a odpoví připravenými řádky. */
  function fakeEvolu(answers: ReadonlyArray<number>, bound: unknown[]) {
    let call = 0;
    return {
      createQuery: (cb: (db: unknown) => unknown) =>
        cb({
          selectFrom: () => ({
            select: (expr: unknown) => expr,
          }),
        }),
      loadQuery: async () => [{ count: answers[call++] }],
      bound,
    };
  }

  it("bez ownera počítá všechno, jako to dělal dřív", async () => {
    const evolu = fakeEvolu([4665], []);
    await expect(localMessageCount(evolu, null)).resolves.toBe(4665);
  });

  it("nula s neprázdnou tabulkou je „nevím“, ne prázdná kopie", async () => {
    // Past kolem BLOBu: `ownerId` je blob, porovnání s řetězcem by neodpovídalo
    // ničemu. Sebejistá nula by odmítla přidělit kód každému dalšímu úkolu.
    const evolu = fakeEvolu([0, 4665], []);
    await expect(localMessageCount(evolu, "owner-1")).resolves.toBeNull();
  });

  it("zatímco nula nad prázdnou databází je poctivá nula", async () => {
    const evolu = fakeEvolu([0, 0], []);
    await expect(localMessageCount(evolu, "owner-1")).resolves.toBe(0);
  });
});
