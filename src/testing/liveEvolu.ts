import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Two live Evolu instances and a relay, for tests that have to run the tools.
 *
 * A guard over the source cannot tell whether a tool works: `td_move_task`
 * passed every one of its tests while no move had ever succeeded. (TODO-553)
 *
 * Isolated on purpose. HOME and the working directory are a fresh temporary
 * directory, so nothing opens `~/.todocko`; the relay is Evolu's own, started
 * here on a free port (from TODOCKO_TEST_PORTS="first-last" when set); the
 * mnemonic is generated and never leaves the process.
 * One environment per test file, because `src/evolu.ts` keeps its instances in
 * the module.
 */

export interface LiveEnv {
  /** Runs a tool the way the server does, arguments checked. */
  call: (name: string, args: Record<string, unknown>) => Promise<any>;
  /** Live rows of a personal table. */
  personalRows: (table: string, columns: string[]) => Promise<any[]>;
  /** Live rows of a shared table, one owner only. */
  sharedRows: (ownerId: string, table: string, columns: string[]) => Promise<any[]>;
  /** A shared project the account owns; returns its owner and project id. */
  createSharedProject: (name: string, code: string) => Promise<{ ownerId: string; projectId: string }>;
  /** What the relay answers about the plan. `undefined` makes it answer 503. */
  setTier: (body: Record<string, unknown> | undefined) => void;
  /** Cuts or restores the way to the relay. */
  setOnline: (online: boolean) => void;
  evolu: typeof import("../evolu.js");
  close: () => Promise<void>;
}

export async function startLiveEvolu(): Promise<LiveEnv> {
  const home = mkdtempSync(join(tmpdir(), "todocko-mcp-live-"));
  const cwd = process.cwd();
  process.env.HOME = home;
  process.chdir(home);

  // Our platform layer installs the polyfills Evolu needs, so it goes first.
  await import("../evoluPlatform.js");
  const { createRun, createRandomBytes, Name, Port } = await import("@evolu/common");
  const { createOwnerSecret, createSharedOwner, ownerSecretToMnemonic } = await import("@evolu/common/local-first");
  const { createRelay, createRelayDeps } = await import("@evolu/nodejs");

  // Evolu's relay takes a port number, not a socket, so another test file can
  // take the port between finding it and using it.
  const startRelay = async (attempts = 5): Promise<{ relayPort: number; relay: AsyncDisposable }> => {
    const relayPort = await freePort();
    try {
      const relay = await createRun(createRelayDeps())(
        createRelay({ port: Port.orThrow(relayPort), name: Name.orThrow("relay"), isOwnerWithinQuota: () => true }),
      );
      if (relay.ok) return { relayPort, relay: relay.value as unknown as AsyncDisposable };
    } catch (error) {
      if (attempts <= 1) throw error;
    }
    if (attempts <= 1) throw new Error("the test relay did not start");
    return startRelay(attempts - 1);
  };
  const { relayPort, relay } = await startRelay();

  let tier: Record<string, unknown> | undefined = { tier: "pro" };
  let online = true;
  const { server, dropSockets } = startFront(relayPort, () => tier, () => online);
  const port = await listen(server);

  const randomBytes = createRandomBytes();
  const mnemonic = ownerSecretToMnemonic(createOwnerSecret({ randomBytes }));
  process.env.TODOCKO_MNEMONIC = mnemonic;
  process.env.TODOCKO_RELAY_URL = `ws://127.0.0.1:${port}`;

  const evolu = await import("../evolu.js");
  // The relay is fixed when that module loads. If the test file had imported it
  // (or a tool) statically, it would hold another one, production by default.
  const relays = evolu.getSyncHealth().relayServers.map((url) => new URL(url).host);
  if (relays.length !== 1 || relays[0] !== `127.0.0.1:${port}`) {
    throw new Error("src/evolu.ts was loaded before the test relay was set; import tools dynamically, after startLiveEvolu()");
  }
  const { handleToolCall } = await import("../tools/index.js");
  await evolu.initEvolu(mnemonic);
  await evolu.initProjectEvolu();
  await evolu.waitForEvolu();
  const app = evolu.getEvolu()!;
  const project = evolu.getProjectEvolu()!;

  const live = (instance: any, table: string, columns: string[]) =>
    instance.loadQuery(
      instance.createQuery((db: any) => db.selectFrom(table).select(columns).where("isDeleted", "is not", 1)),
    ) as Promise<any[]>;

  return {
    evolu,
    call: (name, args) => handleToolCall(name, args, app),
    personalRows: (table, columns) => live(app, table, columns),
    sharedRows: async (ownerId, table, columns) =>
      (await live(project, table, [...columns, "ownerId"])).filter((r) => r.ownerId === ownerId),
    createSharedProject: async (name, code) => {
      // The app does this when a project is shared; the server has no tool
      // for it. An owned shared project also has a personal row of the same id.
      const secret = createOwnerSecret({ randomBytes });
      const owner = createSharedOwner(secret);
      const own = app.insert("project", { name, code, color: "#123456", position: 0 } as any);
      project.update("project", { id: own.id, name, code, color: "#123456", position: 0 } as any, { owner } as any);
      app.insert("projectRef", {
        projectId: own.id,
        sharedOwnerId: owner.id,
        ownerSecret: Buffer.from(secret).toString("base64"),
        name,
        code,
        color: "#123456",
        isOwner: 1,
        permission: "admin",
        joinedAt: new Date().toISOString(),
      } as any);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { ownerId: owner.id as string, projectId: own.id as string };
    },
    setTier: (body) => {
      tier = body;
    },
    setOnline: (value) => {
      online = value;
      if (!value) dropSockets();
    },
    close: async () => {
      online = false;
      dropSockets();
      server.close();
      await (app as any)[Symbol.asyncDispose]?.();
      await (project as any)[Symbol.asyncDispose]?.();
      await relay[Symbol.asyncDispose]();
      process.chdir(cwd);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Listens on a free port, or on any free one of TODOCKO_TEST_PORTS. */
async function listen(server: Server): Promise<number> {
  const [first, last] = (process.env.TODOCKO_TEST_PORTS ?? "0-0").split("-").map(Number) as [number, number];
  const size = last - first + 1;
  const offset = Math.floor(Math.random() * size);
  for (let i = 0; i < size; i++) {
    const port = first + ((offset + i) % size);
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (bound) return (server.address() as AddressInfo).port;
  }
  throw new Error("no free port for the test relay");
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** What production puts in front of the relay: the HTTP API on one port with the sockets. */
function startFront(
  relayPort: number,
  tier: () => Record<string, unknown> | undefined,
  online: () => boolean,
): { server: Server; dropSockets: () => void } {
  const sockets = new Set<{ destroy: () => void }>();
  const server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!online()) return req.destroy();
    if (req.url?.startsWith("/api/owner-tier/")) {
      const body = tier();
      return body ? reply(200, body) : reply(503, { error: "unavailable" });
    }
    if (req.url?.startsWith("/api/owner-group")) return reply(200, { ok: true });
    return reply(404, { error: "not found" });
  });
  server.on("upgrade", (req, socket, head) => {
    if (!online()) return void socket.destroy();
    const upstream = connect(relayPort, "127.0.0.1", () => {
      const headers = req.rawHeaders.reduce((out, value, i) => out + value + (i % 2 ? "\r\n" : ": "), "");
      upstream.write(`GET ${req.url} HTTP/1.1\r\n${headers}\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    for (const s of [socket, upstream]) {
      sockets.add(s);
      s.on("error", () => s.destroy());
      s.on("close", () => {
        sockets.delete(s);
        socket.destroy();
        upstream.destroy();
      });
    }
  });
  return {
    server,
    dropSockets: () => {
      for (const s of sockets) s.destroy();
    },
  };
}
