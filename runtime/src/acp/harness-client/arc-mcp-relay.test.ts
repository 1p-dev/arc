import { mkdtemp, rm } from "node:fs/promises";
import { connect as connectSocket, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_HARNESS, CODEX_HARNESS } from "../../canon/harnesses/index.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  rebindHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
  revokeHarnessSessionCredential,
} from "../../mcp-server/harness-session/credential.js";
import type { HarnessMcpAnswer } from "../../mcp-server/harness-session/in-process.js";
import { isArcMcpMissingMessage } from "../runtime/arc-mcp-missing.js";
import { ARC_MCP_ATTACHED_NOTIFICATION } from "./arc-mcp-bridge-script.js";
import { ArcMcpRelaySockets } from "./arc-mcp-relay-socket.js";
import {
  ARC_MCP_RELAY_ERROR,
  ARC_MCP_RELAY_MAX_IN_FLIGHT,
  ARC_MCP_RELAY_MAX_LINE_BYTES,
  ArcMcpRelay,
  type ArcMcpRelayDeps,
} from "./arc-mcp-relay.js";
import { arcMcpFor } from "./arc-mcp.js";

/**
 * The gateway's end of Arc's MCP bridge (`arc-mcp-relay.ts`): every line is answered as the session the relay was made
 * for, whatever it says, through the gateway's own door (doubled here); oversized lines end the connection; requests
 * are bounded, cancellable and never answered twice.
 */

const SESSION = "agent:codex:acp:relay-test";

type Asked = { sessionKey: string; message: Record<string, unknown>; signal?: AbortSignal; harnessRun?: string };

function relayWith(answer: (asked: Asked) => Promise<HarnessMcpAnswer>, deps: Partial<ArcMcpRelayDeps> = {}) {
  const asked: Asked[] = [];
  const relay = new ArcMcpRelay(SESSION, {
    answer: (async (params: Asked) => {
      asked.push(params);
      return await answer(params);
    }) as ArcMcpRelayDeps["answer"],
    token: () => "eh_relay-fixture", // secret-scan-ok: a fixture, minted nowhere
    run: () => "hr_relay-fixture",
    catalogue: async () => undefined,
    ...deps,
  });
  return { relay, asked };
}

/** A connection of a launch made in `run`, the session's run now unless a test names another. */
function connection(relay: ArcMcpRelay, run: string | undefined = relay.run()) {
  const written: string[] = [];
  let closed = 0;
  const handler = relay.serverFor(run)({
    write: async (data) => {
      written.push(Buffer.from(data).toString("utf8"));
    },
    close: () => {
      closed += 1;
    },
  });
  const send = (value: unknown) =>
    handler.onData(Buffer.from(`${typeof value === "string" ? value : JSON.stringify(value)}\n`));
  return {
    handler,
    send,
    answers: () =>
      written
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    closed: () => closed,
  };
}

const echo = async (asked: Asked): Promise<HarnessMcpAnswer> => ({
  kind: "answer",
  message: { jsonrpc: "2.0", id: asked.message.id as number, result: { method: asked.message.method } },
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("the gateway's end of Arc's MCP bridge", () => {
  it("answers each request as the session it was made for, whatever the line names", async () => {
    const { relay, asked } = relayWith(echo);
    const conn = connection(relay);
    conn.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "context_search",
        arguments: { sessionKey: "agent:main:main" },
        _meta: { sessionKey: "agent:other:acp:x" },
      },
    });
    await settle();
    expect(asked.map((entry) => entry.sessionKey)).toEqual([SESSION]);
    expect(conn.answers()).toEqual([{ jsonrpc: "2.0", id: 1, result: { method: "tools/call" } }]);
  });

  it("puts a line split across chunks together, and answers lines that came in one chunk one by one", async () => {
    const { relay } = relayWith(echo);
    const conn = connection(relay);
    const first = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "a" });
    conn.handler.onData(Buffer.from(first.slice(0, 10)));
    conn.handler.onData(Buffer.from(`${first.slice(10)}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "b" })}\n`));
    await settle();
    expect(conn.answers().map((answer) => answer.id)).toEqual([1, 2]);
  });

  it("ends the connection on a line over the body cap, and asks nothing for it", async () => {
    const { relay, asked } = relayWith(echo);
    const conn = connection(relay);
    conn.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { pad: "x".repeat(ARC_MCP_RELAY_MAX_LINE_BYTES) },
    });
    await settle();
    expect(asked).toHaveLength(0);
    expect(conn.closed()).toBe(1);
    // Nothing after the end is read.
    conn.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await settle();
    expect(asked).toHaveLength(0);
  });

  it("ends the connection when an unended line grows past the cap, without waiting for its newline", () => {
    const { relay, asked } = relayWith(echo);
    const conn = connection(relay);
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    for (let sent = 0; sent <= ARC_MCP_RELAY_MAX_LINE_BYTES; sent += chunk.byteLength) {
      conn.handler.onData(chunk);
    }
    expect(conn.closed()).toBe(1);
    expect(asked).toHaveLength(0);
  });

  it("refuses requests past the in-flight bound one by one, and takes more once they are answered", async () => {
    const releases: Array<() => void> = [];
    const { relay, asked } = relayWith(
      (entry) =>
        new Promise<HarnessMcpAnswer>((resolve) => {
          releases.push(() =>
            resolve({ kind: "answer", message: { jsonrpc: "2.0", id: entry.message.id as number, result: {} } }),
          );
        }),
    );
    const conn = connection(relay);
    for (let id = 1; id <= ARC_MCP_RELAY_MAX_IN_FLIGHT + 2; id += 1) {
      conn.send({ jsonrpc: "2.0", id, method: "tools/call" });
    }
    await settle();
    expect(asked).toHaveLength(ARC_MCP_RELAY_MAX_IN_FLIGHT);
    const busy = conn
      .answers()
      .filter((answer) => (answer.error as { code?: number } | undefined)?.code === ARC_MCP_RELAY_ERROR.busy);
    expect(busy.map((answer) => answer.id)).toEqual([ARC_MCP_RELAY_MAX_IN_FLIGHT + 1, ARC_MCP_RELAY_MAX_IN_FLIGHT + 2]);
    for (const release of releases.splice(0)) {
      release();
    }
    await settle();
    conn.send({ jsonrpc: "2.0", id: 99, method: "ping" });
    await settle();
    expect(asked).toHaveLength(ARC_MCP_RELAY_MAX_IN_FLIGHT + 1);
  });

  it("lets a request the bridge cancels go, and never answers it", async () => {
    let release: (() => void) | undefined;
    const { relay, asked } = relayWith(
      (entry) =>
        new Promise<HarnessMcpAnswer>((resolve) => {
          release = () =>
            resolve({ kind: "answer", message: { jsonrpc: "2.0", id: entry.message.id as number, result: {} } });
        }),
    );
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 5, method: "tools/call" });
    await settle();
    conn.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 5 } });
    await settle();
    expect(asked[0]?.signal?.aborted).toBe(true);
    release?.();
    await settle();
    expect(conn.answers()).toEqual([]);
  });

  it("answers a request that is not one Arc's MCP takes with an error, and a bad notification with nothing", async () => {
    const { relay, asked } = relayWith(echo);
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 3, method: 42 });
    conn.send({ jsonrpc: "2.0", id: 4, result: {} });
    conn.send([{ jsonrpc: "2.0", id: 6, method: "a" }]);
    conn.send({ jsonrpc: "2.0", method: "x\ny" });
    conn.send("not json");
    await settle();
    expect(asked).toHaveLength(0);
    expect(conn.answers().map((answer) => [answer.id, (answer.error as { code?: number }).code])).toEqual([
      [3, ARC_MCP_RELAY_ERROR.invalidRequest],
      [4, ARC_MCP_RELAY_ERROR.invalidRequest],
    ]);
  });

  it("says the session has no Arc MCP when its credential is gone", async () => {
    const { relay } = relayWith(async () => ({ kind: "none" }));
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await settle();
    expect(conn.answers()).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        error: { code: ARC_MCP_RELAY_ERROR.unavailable, message: "This session has no Player One MCP now." },
      },
    ]);
  });

  it("says nothing of a failure but that it failed", async () => {
    const { relay } = relayWith(async () => {
      throw new Error("secret detail eh_leak"); // secret-scan-ok: a fixture
    });
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await settle();
    expect(JSON.stringify(conn.answers())).not.toContain("eh_leak");
    expect(conn.answers()[0]?.error).toEqual({
      code: ARC_MCP_RELAY_ERROR.internal,
      message: "Player One's MCP failed to answer.",
    });
  });

  it("greets with the catalogue only beside the credential it was asked with", async () => {
    let token = "eh_first"; // secret-scan-ok: a fixture
    const catalogue = vi.fn(async () => ({
      protocolVersion: "2025-06-18",
      capabilities: {},
      tools: [{ name: "journal" }],
    }));
    const { relay } = relayWith(echo, { token: () => token, catalogue });
    expect(JSON.parse(relay.greeting().toString())).toEqual({});
    await relay.prepare();
    await relay.prepare();
    expect(catalogue).toHaveBeenCalledTimes(1);
    expect(JSON.parse(relay.greeting().toString())).toMatchObject({ tools: [{ name: "journal" }] });
    token = "eh_minted-again"; // secret-scan-ok: a fixture
    expect(JSON.parse(relay.greeting().toString())).toEqual({});
    expect(relay.greeting().toString()).not.toContain("eh_");
  });

  it("does not cache an undefined catalogue, so a later prepare asks again and populates the greeting", async () => {
    let calls = 0;
    const catalogue = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return undefined;
      }
      return {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        tools: [{ name: "journal" }],
      };
    });
    const { relay } = relayWith(echo, { catalogue });
    await relay.prepare();
    expect(JSON.parse(relay.greeting().toString())).toEqual({});
    await relay.prepare();
    expect(catalogue).toHaveBeenCalledTimes(2);
    expect(JSON.parse(relay.greeting().toString())).toMatchObject({ tools: [{ name: "journal" }] });
    // Once a catalogue succeeded for this token, a subsequent prepare uses the cached one.
    await relay.prepare();
    expect(catalogue).toHaveBeenCalledTimes(2);
  });

  it("ends every connection and lets their requests go when the session's relay is closed", async () => {
    const { relay, asked } = relayWith(() => new Promise<HarnessMcpAnswer>(() => {}));
    const one = connection(relay);
    const two = connection(relay);
    one.send({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    await settle();
    relay.closeAll();
    expect(one.closed()).toBe(1);
    expect(two.closed()).toBe(1);
    expect(asked[0]?.signal?.aborted).toBe(true);
  });
});

/**
 * Security review of lane L, M1: a connection is bound to the run of the session's credential it opened under
 * (`credential.ts`, "One run of the harness"). A revoke and a new mint start another run, so a bridge of a harness
 * process Arc lost track of is never answered under the credential minted for the process that replaced it; a move,
 * which re-mints for the same process, keeps the run and the connection.
 */
describe("a relay connection lasts as long as the run it opened under", () => {
  const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });

  it("ends a connection at its next line once its run is over, asks nothing for it, and answers a new connection", async () => {
    let run: string | undefined = "hr_first";
    const { relay, asked } = relayWith(echo, { run: () => run });
    const earlier = connection(relay);
    earlier.send(ping(1));
    await settle();
    expect(earlier.answers()).toHaveLength(1);

    run = "hr_second"; // revoked, then minted again for the next run
    earlier.send(ping(2));
    await settle();
    expect(earlier.closed()).toBe(1);
    expect(earlier.answers()).toHaveLength(1);
    expect(asked).toHaveLength(1);

    const later = connection(relay);
    later.send(ping(3));
    await settle();
    expect(later.answers()).toEqual([{ jsonrpc: "2.0", id: 3, result: { method: "ping" } }]);
    expect(asked[1]?.harnessRun).toBe("hr_second");
  });

  it("ends a connection whose session holds no credential now, and one opened while it held none", async () => {
    let run: string | undefined = "hr_first";
    const { relay, asked } = relayWith(echo, { run: () => run });
    const open = connection(relay);
    run = undefined; // revoked, nothing minted yet
    const opened = connection(relay);
    open.send(ping(1));
    run = "hr_second";
    opened.send(ping(2));
    await settle();
    expect(open.closed()).toBe(1);
    expect(opened.closed()).toBe(1);
    expect(asked).toHaveLength(0);
  });

  it("keeps a connection through a re-mint that keeps the run, as a move does", async () => {
    let token = "eh_before-the-move"; // secret-scan-ok: a fixture
    const { relay } = relayWith(echo, { token: () => token, run: () => "hr_same" });
    const conn = connection(relay);
    conn.send(ping(1));
    token = "eh_after-the-move"; // secret-scan-ok: a fixture
    conn.send(ping(2));
    await settle();
    expect(conn.closed()).toBe(0);
    expect(conn.answers().map((answer) => answer.id)).toEqual([1, 2]);
  });

  it("asks the door with the run it opened under, and ends the connection when that run ends while a line waits", async () => {
    let run = "hr_first";
    let answerNow: (answer: HarnessMcpAnswer) => void = () => {};
    const { relay, asked } = relayWith(() => new Promise<HarnessMcpAnswer>((resolve) => (answerNow = resolve)), {
      run: () => run,
    });
    const conn = connection(relay);
    conn.send(ping(1));
    await settle();
    expect(asked[0]?.harnessRun).toBe("hr_first");
    run = "hr_second";
    // The door, asked with the earlier run, answers none: nothing is said on the old connection, and it ends.
    answerNow({ kind: "none" });
    await settle();
    expect(conn.answers()).toEqual([]);
    expect(conn.closed()).toBe(1);
  });
});

describe("a relay connection and the real credential registry", () => {
  const KEY = "agent:codex:acp:relay-run";

  afterEach(() => {
    resetHarnessSessionCredentialsForTests();
  });

  function relayOnRegistry() {
    const relay = new ArcMcpRelay(KEY, {
      answer: (async (params: Asked) => await echo(params)) as ArcMcpRelayDeps["answer"],
      catalogue: async () => undefined,
    });
    return relay;
  }

  it("closes a connection of the earlier run after a revoke and a new mint, and keeps one through a move", async () => {
    ensureHarnessSessionCredential({ sessionKey: KEY, starterSessionKey: "agent:main:main", agent: "codex" });
    const relay = relayOnRegistry();
    const moved = connection(relay);
    rebindHarnessSessionCredential(KEY, "agent:main:other");
    moved.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await settle();
    expect(moved.closed()).toBe(0);
    expect(moved.answers()).toHaveLength(1);

    revokeHarnessSessionCredential(KEY);
    ensureHarnessSessionCredential({ sessionKey: KEY, starterSessionKey: "agent:main:other", agent: "codex" });
    moved.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await settle();
    expect(moved.closed()).toBe(1);
    expect(moved.answers()).toHaveLength(1);

    const fresh = connection(relay);
    fresh.send({ jsonrpc: "2.0", id: 3, method: "ping" });
    await settle();
    expect(fresh.closed()).toBe(0);
    expect(fresh.answers()).toEqual([{ jsonrpc: "2.0", id: 3, result: { method: "ping" } }]);
  });
});

/**
 * The run ends only where the manager lets the runtime go, and what serves a launch is bound to the run it started in
 * (security review of lane L, M1, the orchestrator's two follow-ups).
 */
describe("a relay's run, from the manager's side and the launch's", () => {
  const KEY = "agent:codex:acp:relay-launch";

  afterEach(() => {
    resetHarnessSessionCredentialsForTests();
  });

  /** A relay whose door answers only under the session's live credential of the run a line is asked with. */
  function relayOnDoor() {
    const asked: Asked[] = [];
    const relay = new ArcMcpRelay(KEY, {
      answer: (async (params: Asked): Promise<HarnessMcpAnswer> => {
        asked.push(params);
        return readHarnessSessionMcpAccess(params.sessionKey)?.harnessRun === params.harnessRun
          ? await echo(params)
          : { kind: "none" };
      }) as ArcMcpRelayDeps["answer"],
      catalogue: async () => undefined,
    });
    return { relay, asked };
  }

  it("keeps Arc's MCP for a moved harness that called a tool between the move's row and its re-mint", async () => {
    ensureHarnessSessionCredential({ sessionKey: KEY, starterSessionKey: "agent:main:main", agent: "codex" });
    const { relay } = relayOnDoor();
    const conn = connection(relay);
    // The tool call in the window: the session no longer stands as its credential was bound, and a session tool
    // revokes it, leaving the run standing (`tools/session-standing.ts`).
    revokeHarnessSessionCredential(KEY, Date.now(), { keepRun: true });
    conn.send({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    await settle();
    expect(conn.closed()).toBe(0);
    expect((conn.answers()[0]?.error as { code?: number } | undefined)?.code).toBe(ARC_MCP_RELAY_ERROR.unavailable);
    // The move's follow-up re-mints for the new manager in the same run, and the same bridge goes on.
    expect(rebindHarnessSessionCredential(KEY, "agent:main:other")).toBeDefined();
    conn.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await settle();
    expect(conn.closed()).toBe(0);
    expect(conn.answers().at(-1)).toEqual({ jsonrpc: "2.0", id: 2, result: { method: "ping" } });
  });

  it("gives an idle computer connection that first speaks after a new run nothing, and ends it", async () => {
    ensureHarnessSessionCredential({ sessionKey: KEY, starterSessionKey: "agent:main:main", agent: "codex" });
    const { relay, asked } = relayOnDoor();
    const holders = { sockets: new ArcMcpRelaySockets(), relays: new Map([[KEY, relay]]) };
    const launch = await arcMcpFor({
      sessionKey: KEY,
      definition: CODEX_HARNESS,
      onComputer: true,
      overAcp: undefined,
      holders,
    });
    // The manager let the runtime go and the next start minted again: another run.
    revokeHarnessSessionCredential(KEY);
    ensureHarnessSessionCredential({ sessionKey: KEY, starterSessionKey: "agent:main:main", agent: "codex" });
    // The gateway hears of a connection only at its first byte (Sidekick's relay), here after the new run began.
    const written: string[] = [];
    let closed = 0;
    const handler = launch.relay?.serve({
      write: async (data) => {
        written.push(Buffer.from(data).toString("utf8"));
      },
      close: () => {
        closed += 1;
      },
    });
    handler?.onData(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`));
    await settle();
    expect(closed).toBe(1);
    expect(written).toEqual([]);
    expect(asked).toEqual([]);
    await holders.sockets.closeAll();
  });
});

describe("a load that changed the session's tool list (lane U)", () => {
  it("is followed by notifications/tools/list_changed after its answer, and the catalogue is asked for again", async () => {
    const catalogue = vi.fn(async () => undefined);
    const { relay } = relayWith(
      async (asked) => ({
        kind: "answer",
        message: { jsonrpc: "2.0", id: asked.message.id as number, result: { content: [] } },
        toolsChanged: true,
      }),
      { catalogue },
    );
    await relay.prepare();
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "tools_load" } });
    await settle();
    expect(conn.answers()).toEqual([
      { jsonrpc: "2.0", id: 4, result: { content: [] } },
      { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
    ]);
    expect(catalogue).toHaveBeenCalledTimes(2);
  });

  it("sends no notice for an answer that changed nothing", async () => {
    const { relay } = relayWith(echo);
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "tools_search" } });
    await settle();
    expect(conn.answers()).toEqual([{ jsonrpc: "2.0", id: 5, result: { method: "tools/call" } }]);
  });
});

describe("arcMcpFor fail-closed local socket", () => {
  const KEY = "agent:codex:acp:socket-fail";

  afterEach(() => {
    resetHarnessSessionCredentialsForTests();
  });

  it("throws instead of returning NONE when a credentialed session cannot open its local relay socket", async () => {
    ensureHarnessSessionCredential({ sessionKey: KEY, starterSessionKey: "agent:main:main", agent: "codex" });
    const failingSockets = {
      socketPath: async () => undefined,
      close: async () => {},
      closeAll: async () => {},
    } as unknown as ArcMcpRelaySockets;
    const holders = { sockets: failingSockets, relays: new Map() };
    const error = await arcMcpFor({
      sessionKey: KEY,
      definition: CODEX_HARNESS,
      onComputer: false,
      overAcp: undefined,
      holders,
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(isArcMcpMissingMessage(message)).toBe(true);
    expect(message).toMatch(/local MCP relay socket could not be opened/u);
  });
});

describe("ArcMcpRelay attach tracking", () => {
  it("marks a connection attached on notifications/arc_mcp_attached and clears on close", async () => {
    const { relay } = relayWith(async () => ({ kind: "answer" }));
    expect(relay.hasAttachedConnection()).toBe(false);
    expect(await relay.waitForAttached(15)).toBe(false);

    const conn = connection(relay);
    const waiting = relay.waitForAttached(1_000);
    conn.send({ jsonrpc: "2.0", method: ARC_MCP_ATTACHED_NOTIFICATION });
    expect(await waiting).toBe(true);
    expect(relay.hasAttachedConnection()).toBe(true);

    conn.handler.onClosed();
    expect(relay.hasAttachedConnection()).toBe(false);
  });

  it("marks a connection attached on a clean upstream tools/list answer, never on error or stale run", async () => {
    let run = "run-1";
    let shouldError = true;
    const { relay } = relayWith(
      async ({ message }) =>
        shouldError
          ? {
              kind: "answer",
              message: { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "boom" } } as never,
            }
          : { kind: "answer", message: { jsonrpc: "2.0", id: message.id, result: { tools: [] } } as never },
      { run: () => run },
    );

    const conn = connection(relay, "run-1");
    conn.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await vi.waitFor(() => expect(conn.answers()).toHaveLength(1));
    expect(relay.hasAttachedConnection()).toBe(false);

    shouldError = false;
    conn.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await vi.waitFor(() => expect(conn.answers()).toHaveLength(2));
    expect(relay.hasAttachedConnection()).toBe(true);

    relay.closeAll();
    expect(relay.hasAttachedConnection()).toBe(false);

    // Stale run connection cannot mark the relay attached.
    run = "run-2";
    const stale = connection(relay, "run-1");
    stale.send({ jsonrpc: "2.0", method: ARC_MCP_ATTACHED_NOTIFICATION });
    expect(relay.hasAttachedConnection()).toBe(false);
  });

  it("lets one poll phase read a buffered attach line after an event-loop stall exceeds waitForAttached", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "arc-mcp-stall-"));
    const socketPath = path.join(dir, "s");
    const { relay } = relayWith(async () => ({ kind: "answer" }));
    let serverReadyResolve!: () => void;
    const serverReady = new Promise<void>((resolve) => {
      serverReadyResolve = resolve;
    });
    const server = createServer((socket) => {
      const handler = relay.serverFor(relay.run())({
        write: async (data) => {
          socket.write(data);
        },
        close: () => {
          socket.destroy();
        },
      });
      socket.on("data", (chunk) => handler.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
      socket.on("close", () => handler.onClosed());
      serverReadyResolve();
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = connectSocket(socketPath);
    try {
      await Promise.all([new Promise<void>((resolve) => client.once("connect", resolve)), serverReady]);
      const waiting = relay.waitForAttached(20);
      client.write(`${JSON.stringify({ jsonrpc: "2.0", method: ARC_MCP_ATTACHED_NOTIFICATION })}\n`);
      // Stall the event loop past the 20 ms timer so the timer expires before libuv's poll phase reads the socket.
      const until = performance.now() + 60;
      while (performance.now() < until) {
        // busy wait
      }
      expect(await waiting).toBe(true);
      expect(relay.hasAttachedConnection()).toBe(true);
    } finally {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("warns on closed-unattached only for harnesses that declare attachesAtOpen", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "arc-mcp-warn-"));
    const records: string[] = [];
    setLoggerOverride({ level: "info", file: path.join(logDir, "gateway.log") });
    const unregister = registerLogTransport((record) => {
      records.push(JSON.stringify(record));
    });
    try {
      const codexKey = "agent:codex:acp:warn-check";
      const agyKey = "agent:agy-pc:acp:warn-check";
      ensureHarnessSessionCredential({ sessionKey: codexKey, starterSessionKey: "agent:lead:main", agent: "codex" });
      ensureHarnessSessionCredential({
        sessionKey: agyKey,
        starterSessionKey: "agent:lead:main",
        agent: "antigravity",
      });
      const holders = {
        sockets: {
          socketPath: async () => "/tmp/unused",
          close: async () => {},
          closeAll: async () => {},
        } as unknown as ArcMcpRelaySockets,
        relays: new Map<string, ArcMcpRelay>(),
        relayDeps: { catalogue: async () => undefined },
      };

      // Codex does not declare attachesAtOpen: unattached close must stay silent.
      await arcMcpFor({
        sessionKey: codexKey,
        definition: CODEX_HARNESS,
        onComputer: true,
        overAcp: undefined,
        holders,
      });
      const codexRelay = holders.relays.get(codexKey)!;
      connection(codexRelay).handler.onClosed();
      expect(records.some((r) => r.includes("evt=arc-mcp-relay-closed-unattached"))).toBe(false);

      // Antigravity declares attachesAtOpen: unattached close logs the warning.
      await arcMcpFor({
        sessionKey: agyKey,
        definition: ANTIGRAVITY_HARNESS,
        onComputer: true,
        overAcp: undefined,
        holders,
      });
      const agyRelay = holders.relays.get(agyKey)!;
      connection(agyRelay).handler.onClosed();
      expect(records.some((r) => r.includes("evt=arc-mcp-relay-closed-unattached") && r.includes(agyKey))).toBe(true);
    } finally {
      unregister();
      resetLogger();
      resetHarnessSessionCredentialsForTests();
      await rm(logDir, { recursive: true, force: true });
    }
  });
});
