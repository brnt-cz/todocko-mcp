import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let syncedOwners = new Set<string>();
const listeners = new Set<() => void>();

const useOwner = vi.fn(() => unuse);
const unuse = vi.fn();
const deleteOwner = vi.fn(async () => ({ ok: true }));

vi.mock("./evolu.js", async () => {
  // A fixed account secret, so the shard owners below are a known vector.
  // (TODO-534)
  const { createAppOwner } = await vi.importActual<typeof import("@evolu/common")>("@evolu/common");
  const appOwner = createAppOwner(new Uint8Array(32).fill(7) as never);
  return {
  getAppOwner: () => appOwner,
  getAppOwnerId: () => "account",
  getEvolu: () => ({
    name: "todocko",
    useOwner: (...args: unknown[]) => useOwner(...(args as [])),
    deleteOwner: (...args: unknown[]) => deleteOwner(...(args as [])),
  }),
  getRelayServers: () => ["wss://relay"],
  getAppSyncState: () => ({
    name: "todocko",
    get: () => ({ synced: [...syncedOwners] }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }),
  };
});

// The real deriveShardOwner, not a stand-in. A mock that ignored the path let
// a change of `['attachment', id]` pass, and then MCP could not read a single
// attachment uploaded by the app. (TODO-534)
vi.mock("@evolu/common", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@evolu/common")>()),
  createOwnerWebSocketTransport: ({ url }: { url: string }) => ({ type: "WebSocket", url }),
}));

vi.mock("@evolu/common/local-first", () => ({
  syncStateToOwnerSyncStatus: (state: { synced: string[] } | null, _name: unknown, ownerId: string) => ({
    type: state?.synced.includes(ownerId) ? "Synced" : "Syncing",
  }),
}));

vi.mock("./utils/ownerSignature.js", () => ({
  signOwnerRequest: async () => ({ "X-Owner-Id": "account" }),
}));

vi.mock("./tools/pure.js", () => ({ RELAY_REQUEST_TIMEOUT_MS: 10_000, relayHttpBase: () => "https://relay.example" }));

import {
  attachmentShardPath,
  deleteShard,
  publishShard,
  shardOwnerOf,
  waitForOwnerSynced,
  withShardContent,
} from "./attachmentShards.js";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { findAppDb, appIsPresent } from "./appSchemaParse.ts";
import { readSrc, parse, callsIn, calleeName, functionBody, type Node } from "./testing/guardSource.js";

/** Shard owners of the fixed account above, for attachments a1 and a2. */
const A1 = "pcn5ztgyFuwzaxMYXFcPvA";
const A1_WRITE_KEY = "RmA2PDw4JsV_8UvaTDgQIQ";
const A2 = "CdK1hgUow_6ekrGD--xW-w";

const markSynced = (ownerId: string) => {
  syncedOwners.add(ownerId);
  for (const listener of [...listeners]) listener();
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  syncedOwners = new Set();
  listeners.clear();
  vi.clearAllMocks();
  process.env.TODOCKO_MNEMONIC = "nezalezi na hodnote, podpis je zamockovany";
  deleteOwner.mockResolvedValue({ ok: true });
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ deleted: {} }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.TODOCKO_MNEMONIC;
});

describe("odvozeni shardu", () => {
  it("cesta i owner vychazeji z id prilohy, takze neni co ukladat", () => {
    expect(attachmentShardPath("a1")).toBe("attachment/a1");
    // Known vector: deriveShardOwner(createAppOwner(32 x 0x07), ['attachment', id]),
    // computed with @evolu/common 8.28.0 in both MCP and the app. A different
    // path or a different split of `contentShard` gives a different owner, and
    // the content the app uploaded is then out of reach. (TODO-534)
    expect(shardOwnerOf("attachment/a1").id).toBe(A1);
    expect(Buffer.from(shardOwnerOf("attachment/a1").writeKey).toString("base64url")).toBe(A1_WRITE_KEY);
    expect(shardOwnerOf("attachment/a2").id).toBe(A2);
  });

  it("derives the shard owner from the same path as the app (TODO-534)", () => {
    // The vector above pins MCP. This pins the app to the same path, as far as
    // it can be read without running the app's Evolu.
    const pathArgs = (source: string, file: string) =>
      callsIn(parse(source, file).program)
        .filter((c) => calleeName(c) === "deriveShardOwner")
        .map((c) => {
          const arr = c.arguments[1];
          expect(arr?.type, `${file}: the path is an array literal`).toBe("ArrayExpression");
          return arr.elements.map((e: Node) => (e.type === "Literal" ? `'${e.value}'` : e.type === "Identifier" ? e.name : e.type));
        });
    const mcp = pathArgs(readSrc("attachmentShards.ts"), "attachmentShards.ts");
    expect(mcp).toEqual([["'attachment'", "attachmentId"]]);
    const appFile = resolve(findAppDb(), "attachmentShards.ts");
    if (!appIsPresent(findAppDb())) return;
    expect(existsSync(appFile), "the app's attachmentShards.ts moved").toBe(true);
    const appSource = readFileSync(appFile, "utf8");
    expect(pathArgs(appSource, "app/attachmentShards.ts")).toEqual(mcp);
    // And the app splits `contentShard` the same way before deriving.
    const appBody = functionBody(appSource, "attachmentShardOwner", "app/attachmentShards.ts");
    expect(appBody).toContain("const [, attachmentId = ''] = contentShard.split('/')");
    expect(functionBody(readSrc("attachmentShards.ts"), "shardOwnerOf", "attachmentShards.ts")).toContain(
      'const [, attachmentId = ""] = contentShard.split("/");',
    );
  });
});

describe("waitForOwnerSynced", () => {
  it("vrati true, jakmile Evolu ownera ohlasi jako vyrovnaneho", async () => {
    const pending = waitForOwnerSynced(A1);
    markSynced(A1);
    await expect(pending).resolves.toBe(true);
  });

  it("po vyprseni casu vrati false, ne chybu", async () => {
    vi.useFakeTimers();
    const pending = waitForOwnerSynced(A1, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe(false);
  });
});

describe("publishShard", () => {
  it("prihlasi shard do skupiny uctu a po nahrani registraci zrusi", async () => {
    const pending = publishShard("attachment/a1");
    markSynced(A1);
    await expect(pending).resolves.toBe(true);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://relay.example/api/owner-group");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      ownerId: "account",
      members: [A1],
    });
    expect(useOwner).toHaveBeenCalledTimes(1);
    // Since Evolu 8.30 the transports sit in an options object. A bare array
    // throws at runtime, and the shard never syncs. (TODO-538)
    expect(useOwner).toHaveBeenCalledWith(
      expect.objectContaining({ id: A1 }),
      { transports: [{ type: "WebSocket", url: "wss://relay" }] },
    );
    expect(unuse).toHaveBeenCalledTimes(1);
  });

  it("nahrani neshodi, kdyz relay prihlasku odmitne", async () => {
    // Skupina je o kvote; obsah se musi ulozit tak jako tak.
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    const pending = publishShard("attachment/a1");
    markSynced(A1);
    await expect(pending).resolves.toBe(true);
  });

  it("nenahrany shard ohlasi jako nenahrany, nepredstira uspech", async () => {
    vi.useFakeTimers();
    const pending = publishShard("attachment/a1");
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toBe(false);
  });
});

describe("withShardContent", () => {
  it("drzi jedinou registraci pro oba ctenare", async () => {
    syncedOwners.add(A1);
    let releaseFirst = () => {};
    const first = withShardContent("attachment/a1", () => new Promise<string>((resolve) => {
      releaseFirst = () => resolve("prvni");
    }));
    await withShardContent("attachment/a1", async () => "druhy");
    expect(unuse).not.toHaveBeenCalled();
    releaseFirst();
    await first;
    expect(useOwner).toHaveBeenCalledTimes(1);
    expect(unuse).toHaveBeenCalledTimes(1);
  });
});

describe("deleteShard", () => {
  it("prilozi relayi zapisovaci klic a az potom maze lokalne", async () => {
    const order: string[] = [];
    fetchMock.mockImplementationOnce(async () => {
      order.push("relay");
      return new Response(JSON.stringify({ deleted: {} }), { status: 200 });
    });
    deleteOwner.mockImplementationOnce(async () => {
      order.push("local");
      return { ok: true };
    });
    await expect(deleteShard("attachment/a1")).resolves.toBe(true);
    expect(order).toEqual(["relay", "local"]);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://relay.example/api/owner-data");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      ownerId: A1,
      writeKey: A1_WRITE_KEY,
    });
  });

  it("kdyz relay odmitne, lokalni kopii necha byt", async () => {
    // Smazat lokalne napred by znamenalo, ze se k datum na relayi uz nikdo
    // nevrati: cesta k shardu odchazi s radkem prilohy.
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "wrong-write-key" }), { status: 403 }));
    await expect(deleteShard("attachment/a1")).resolves.toBe(false);
    expect(deleteOwner).not.toHaveBeenCalled();
  });

  it("neznamy owner na relayi je hotovo, ne chyba", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "unknown-owner" }), { status: 404 }));
    await expect(deleteShard("attachment/a1")).resolves.toBe(true);
    expect(deleteOwner).toHaveBeenCalledTimes(1);
  });
});
