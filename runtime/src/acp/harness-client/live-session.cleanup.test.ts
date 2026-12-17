import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessComputerFacts } from "../../agents/harness-permissions/index.js";
import { CLAUDE_HARNESS, CODEX_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { ensureRemoteHarnessKeyFiles, resetHarnessKeyFileSinksForTests } from "../../vault/harness-key-files-remote.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import { HarnessLiveSession } from "./live-session.js";
import { HarnessConnectionPool } from "./pool.js";
import type { AcpChannel, AcpTransport } from "./transport.js";

type FakeAdapterBehavior = {
  failSetModeForSession?: (sessionId: string) => boolean;
};

type OpenedChannelRecord = {
  id: number;
  stops: number;
  closePeerEarly: () => void;
  events: string[];
  openKeys: Array<{ name: string; env: string; value: string }>;
  putKeys: string[];
  removedKeys: string[];
};

function createFakeTransport(behavior: FakeAdapterBehavior = {}) {
  const channels: OpenedChannelRecord[] = [];
  let nextChannelId = 0;

  const transport: AcpTransport = {
    open: async (launch) => {
      const id = ++nextChannelId;
      const toClient = new TransformStream<Uint8Array, Uint8Array>();
      const clientWriter = toClient.writable.getWriter();
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      let buffered = "";
      let resolveExit: (code: number | null) => void = () => {};
      const exited = new Promise<number | null>((resolve) => {
        resolveExit = resolve;
      });
      let nextSession = 0;
      const openKeys = (launch.keys ?? []).map((key) => ({
        name: key.name,
        env: key.env,
        value: Buffer.from(key.data).toString("utf8"),
      }));
      for (const key of launch.keys ?? []) {
        key.data.fill(0);
      }
      const record: OpenedChannelRecord = {
        id,
        stops: 0,
        events: [],
        openKeys,
        putKeys: [],
        removedKeys: [],
        closePeerEarly: () => {
          void clientWriter.close().catch(() => {});
        },
      };
      channels.push(record);

      const reply = (msgId: unknown, result: unknown) =>
        void clientWriter.write(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: msgId, result })}\n`));
      const fail = (msgId: unknown, code: number, message: string) =>
        void clientWriter.write(
          encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: msgId, error: { code, message } })}\n`),
        );

      const stdin = new WritableStream<Uint8Array>({
        write(chunk) {
          buffered += decoder.decode(chunk, { stream: true });
          for (let at = buffered.indexOf("\n"); at !== -1; at = buffered.indexOf("\n")) {
            const line = buffered.slice(0, at);
            buffered = buffered.slice(at + 1);
            const message = JSON.parse(line) as { id?: unknown; method?: string; params?: { sessionId?: string } };
            if (!message.method) {
              continue;
            }
            record.events.push(message.method);
            if (message.method === "initialize") {
              reply(message.id, {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
              });
            } else if (message.method === "session/new") {
              nextSession += 1;
              reply(message.id, { sessionId: `s-${id}-${nextSession}` });
            } else if (message.method === "session/resume" || message.method === "session/load") {
              reply(message.id, {});
            } else if (message.method === "session/set_mode") {
              const sid = message.params?.sessionId ?? "";
              if (behavior.failSetModeForSession?.(sid)) {
                fail(message.id, -32603, "mode rejected");
              } else {
                reply(message.id, {});
              }
            } else if (message.method === "session/close") {
              reply(message.id, {});
            } else {
              reply(message.id, {});
            }
          }
        },
      });

      const channel: AcpChannel = {
        stdin,
        stdout: toClient.readable,
        exited,
        keyFiles: {
          putKey: async (name) => {
            record.putKeys.push(name);
            return `/tmp/keys/${id}/${name}`;
          },
          removeKey: async (name) => {
            record.removedKeys.push(name);
            return true;
          },
        },
        ...(openKeys.length > 0
          ? { openKeyPaths: Object.fromEntries(openKeys.map((key) => [key.name, `/tmp/keys/${id}/${key.name}`])) }
          : {}),
        stop: async () => {
          record.stops += 1;
          await clientWriter.close().catch(() => {});
          resolveExit(null);
        },
      };
      return channel;
    },
  };

  return { transport, channels };
}

const COMPUTER: AcpRuntimeComputer = { name: "box", nodeId: "node-1", reach: "computer" };
const FACTS: HarnessComputerFacts = { connected: true, platform: "linux", displayName: "Box", relay: true };
const PUBLIC = {
  anthropic: "https://arc.example.com/proxy/anthropic",
  openai: "https://arc.example.com/proxy/openai/v1",
};
const FIXTURE_KEY = "ehk-live-session-cleanup-fixture"; // secret-scan-ok: test fixture

function holdKey(sessionKey: string, harness: string): void {
  holdHarnessSessionKey({
    keyId: `k-${sessionKey}`,
    sessionKey,
    harness,
    access: {
      token: FIXTURE_KEY, // secret-scan-ok: test fixture above
      endpoints: PUBLIC,
    },
  });
}

function makeDeps(
  transport: AcpTransport,
  pool: HarnessConnectionPool,
  options: {
    facts?: () => HarnessComputerFacts;
    ensureKeyFiles?: (input: { sessionKey: string; harness: string; workdir: string }) => Promise<unknown>;
  } = {},
) {
  return {
    connect: (params: Parameters<HarnessConnectionPool["connect"]>[0]) => pool.connect(params),
    release: (connection: Parameters<HarnessConnectionPool["release"]>[0], poolKey: string | undefined) =>
      pool.release(connection, poolKey),
    arcMcp: async () => ({ servers: () => [], env: {} }),
    sharedProcessCwd: () => "/tmp/shared",
    ...(options.ensureKeyFiles ? { ensureKeyFiles: options.ensureKeyFiles } : {}),
    computer: {
      transport: () => transport,
      facts: options.facts ?? (() => FACTS),
      publicEndpoints: () => PUBLIC,
      ensureHome: async () => "/home/sam/.player-one/agents/robin",
      writeFolder: async ({ harness, folder }: { harness: string; folder: string }) =>
        `/home/sam/.player-one/harnesses/${harness}/${folder}`,
      launchEnv: async () => ({}),
    },
  };
}

function perSessionHarness(): HarnessDefinition {
  return { ...CODEX_HARNESS, acp: { ...CODEX_HARNESS.acp, command: "fake-codex" } };
}

function sharedHarness(): HarnessDefinition {
  return { ...CLAUDE_HARNESS, acp: { ...CLAUDE_HARNESS.acp, command: "fake-claude" } };
}

beforeEach(() => {
  resetHarnessSessionKeysForTests();
  resetHarnessKeyFileSinksForTests();
});

afterEach(() => {
  resetHarnessSessionKeysForTests();
  resetHarnessKeyFileSinksForTests();
});

describe("HarnessLiveSession stream cleanup defects", () => {
  it("stops an owned per-session connection when open(resumeSessionId) fails during applyModes", async () => {
    const { transport, channels } = createFakeTransport({
      failSetModeForSession: (sid) => sid === "stored-codex-1",
    });
    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const sessionKey = "agent:robin:acp:codex-fail-mode";
    holdKey(sessionKey, "codex");

    await expect(
      HarnessLiveSession.open({
        plan: {
          sessionKey,
          definition: perSessionHarness(),
          mode: "persistent",
          cwd: "",
          additionalDirectories: [],
          readOnly: false,
          mcpServers: [],
          computer: COMPUTER,
        },
        deps: makeDeps(transport, pool),
        resumeSessionId: "stored-codex-1",
      }),
    ).rejects.toThrow(/mode rejected/);

    expect(channels).toHaveLength(1);
    expect(channels[0]?.stops).toBe(1);
    expect(pool.size).toBe(0);
  });

  it("releases a failed shared resume without stopping the shared adapter held by a live sibling", async () => {
    const { transport, channels } = createFakeTransport({
      failSetModeForSession: (sid) => sid === "stored-claude-fail",
    });
    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const deps = makeDeps(transport, pool);
    const definition = sharedHarness();

    const siblingKey = "agent:robin:acp:claude-sibling";
    holdKey(siblingKey, "claude");
    const sibling = await HarnessLiveSession.open({
      plan: {
        sessionKey: siblingKey,
        definition,
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: COMPUTER,
      },
      deps,
      resumeSessionId: "stored-claude-ok",
    });

    const failingKey = "agent:robin:acp:claude-fail";
    holdKey(failingKey, "claude");
    await expect(
      HarnessLiveSession.open({
        plan: {
          sessionKey: failingKey,
          definition,
          mode: "persistent",
          cwd: "",
          additionalDirectories: [],
          readOnly: false,
          mcpServers: [],
          computer: COMPUTER,
        },
        deps,
        resumeSessionId: "stored-claude-fail",
      }),
    ).rejects.toThrow(/mode rejected/);

    expect(channels).toHaveLength(1);
    expect(channels[0]?.stops).toBe(0);
    expect(channels[0]?.events).toContain("session/close");
    expect(sibling.alive).toBe(true);
    expect(pool.size).toBe(1);

    await sibling.close();
    await pool.stopAll();
  });

  it("stops an owned pending connection discarded by connectFor when it is no longer reusable", async () => {
    const { transport, channels } = createFakeTransport();
    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const deps = makeDeps(transport, pool);
    const sessionKey = "agent:robin:acp:codex-pending";
    holdKey(sessionKey, "codex");

    const session = await HarnessLiveSession.open({
      plan: {
        sessionKey,
        definition: perSessionHarness(),
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: COMPUTER,
      },
      deps,
    });

    // Write a key before first turn so openForKeys() creates a pending per-session connection.
    const written = await ensureRemoteHarnessKeyFiles({
      sessionKey,
      keys: [{ itemId: "item-1", env: "API_KEY", label: "API key" }],
      context: { actorId: "robin", role: "agent" } as never,
      service: {
        harnessHoldsUse: async () => true,
        resolveForRemoteHarnessKeyFile: async () => Buffer.from("fixture-value"),
      } as never,
    });
    expect(written.environment.API_KEY).toContain("/tmp/keys/1/");
    expect(channels).toHaveLength(1);

    // Simulate the pending connection's poolKey no longer matching (owned connection still alive).
    const pendingState = (session as unknown as { pending?: { poolKey: string | undefined; connection: unknown } })
      .pending;
    expect(pendingState).toBeDefined();
    if (pendingState) {
      pendingState.poolKey = undefined;
    }
    // Force connectFor to discard pending by making pending.connection report alive=false without closing channel yet.
    const pendingConn = pendingState?.connection as { ended?: string; stop: () => Promise<void> };
    const stopSpy = vi.spyOn(pendingConn, "stop");
    pendingConn.ended = "stale-for-test";

    await session.ensureCurrent();

    expect(channels).toHaveLength(2);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(channels[0]?.stops).toBe(1);
    expect(channels[1]?.stops).toBe(0);

    await session.close();
    expect(channels[1]?.stops).toBe(1);
    expect(pool.size).toBe(0);
  });

  it("releases a discarded shared pending connection without stopping the shared adapter held by a sibling", async () => {
    const { transport, channels } = createFakeTransport();
    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const deps = makeDeps(transport, pool);
    const definition = sharedHarness();

    const siblingKey = "agent:robin:acp:claude-pending-sibling";
    holdKey(siblingKey, "claude");
    const sibling = await HarnessLiveSession.open({
      plan: {
        sessionKey: siblingKey,
        definition,
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: COMPUTER,
      },
      deps,
      resumeSessionId: "stored-claude-sibling",
    });

    const sessionKey = "agent:robin:acp:claude-pending";
    holdKey(sessionKey, "claude");
    const session = await HarnessLiveSession.open({
      plan: {
        sessionKey,
        definition,
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: COMPUTER,
      },
      deps,
    });

    await ensureRemoteHarnessKeyFiles({
      sessionKey,
      keys: [{ itemId: "item-2", env: "API_KEY", label: "API key" }],
      context: { actorId: "robin", role: "agent" } as never,
      service: {
        harnessHoldsUse: async () => true,
        resolveForRemoteHarnessKeyFile: async () => Buffer.from("fixture-value"),
      } as never,
    });
    expect(channels).toHaveLength(1);

    // Force a poolKey mismatch on the shared pending connection so connectFor discards it.
    const pendingState = (session as unknown as { pending?: { poolKey: string | undefined; connection: unknown } })
      .pending;
    expect(pendingState?.poolKey).toBeDefined();
    if (pendingState) {
      pendingState.poolKey = `${pendingState.poolKey}-stale`;
    }

    await session.ensureCurrent();

    // Shared adapter must never be stopped when a pending shared entry is discarded while a sibling lives on it.
    expect(channels[0]?.stops).toBe(0);
    expect(sibling.alive).toBe(true);

    await session.close();
    await sibling.close();
    await pool.stopAll();
  });

  it("stages multiple keys at stream open when open-keys is advertised, with zero putKey calls and no prompt notice", async () => {
    const { transport, channels } = createFakeTransport();
    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const sessionKey = "agent:robin:acp:codex-open-keys";
    holdKey(sessionKey, "codex");
    const keys = [
      { itemId: "item-1", env: "P1_KEY_FILE_GH", label: "GitHub" },
      { itemId: "item-2", env: "P1_KEY_FILE_NPM", label: "NPM" },
    ];
    const handed: Buffer[] = [];
    const ensure = () =>
      ensureRemoteHarnessKeyFiles({
        sessionKey,
        keys,
        context: { actorId: "robin", role: "agent" } as never,
        service: {
          harnessHoldsUse: async () => true,
          resolveForRemoteHarnessKeyFile: async (_ctx: unknown, itemId: string) => {
            const buf = Buffer.from(`secret-${itemId}`, "utf8");
            handed.push(buf);
            return buf;
          },
        } as never,
      });

    const session = await HarnessLiveSession.open({
      plan: {
        sessionKey,
        definition: perSessionHarness(),
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: COMPUTER,
      },
      deps: makeDeps(transport, pool, {
        facts: () => ({ ...FACTS, openKeys: true, connection: "conn-1" }),
        ensureKeyFiles: ensure,
      }),
    });

    const written = await ensure();
    expect(channels).toHaveLength(1);
    expect(channels[0]?.openKeys.map((k) => k.env)).toEqual(["P1_KEY_FILE_GH", "P1_KEY_FILE_NPM"]);
    expect(channels[0]?.putKeys).toEqual([]);
    expect(written.environment.P1_KEY_FILE_GH).toContain("/tmp/keys/1/");
    expect(written.environment.P1_KEY_FILE_NPM).toContain("/tmp/keys/1/");
    expect(handed.every((buf) => buf.every((b) => b === 0))).toBe(true);

    await session.ensureCurrent();
    expect(channels).toHaveLength(1);
    expect(session.takeKeyFileNotice()).toBeUndefined();

    // Same keys and same connId: next turn keeps the same process.
    await session.ensureCurrent();
    expect(channels).toHaveLength(1);

    await session.close();
    await pool.stopAll();
  });

  it("reopens with fresh open-keys on transient Sidekick reconnect (connId change) and on mid-session key withdrawal", async () => {
    const { transport, channels } = createFakeTransport();
    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const sessionKey = "agent:robin:acp:codex-open-keys-reopen";
    holdKey(sessionKey, "codex");
    let connId = "conn-1";
    const granted = new Set(["item-1", "item-2"]);
    const keys = [
      { itemId: "item-1", env: "P1_KEY_FILE_GH", label: "GitHub" },
      { itemId: "item-2", env: "P1_KEY_FILE_NPM", label: "NPM" },
    ];
    const ensure = () =>
      ensureRemoteHarnessKeyFiles({
        sessionKey,
        keys,
        context: { actorId: "robin", role: "agent" } as never,
        service: {
          harnessHoldsUse: async (_ctx: unknown, itemId: string) => granted.has(itemId),
          resolveForRemoteHarnessKeyFile: async (_ctx: unknown, itemId: string) => Buffer.from(`secret-${itemId}`),
        } as never,
      });

    const session = await HarnessLiveSession.open({
      plan: {
        sessionKey,
        definition: perSessionHarness(),
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: COMPUTER,
      },
      deps: makeDeps(transport, pool, {
        facts: () => ({ ...FACTS, openKeys: true, connection: connId }),
        ensureKeyFiles: ensure,
      }),
    });

    await ensure();
    await session.ensureCurrent();
    session.markPrompted();
    expect(channels).toHaveLength(1);
    expect(channels[0]?.openKeys.map((k) => k.env)).toEqual(["P1_KEY_FILE_GH", "P1_KEY_FILE_NPM"]);

    // Transient Sidekick WebSocket drop + reconnect (conn-1 -> conn-2): next turn detects connId change, stops
    // channel 1 whose env held swept paths, and opens channel 2 with fresh open-keys.
    connId = "conn-2";
    await session.ensureCurrent();
    expect(channels).toHaveLength(2);
    expect(channels[0]?.stops).toBe(1);
    expect(channels[1]?.openKeys.map((k) => k.env)).toEqual(["P1_KEY_FILE_GH", "P1_KEY_FILE_NPM"]);
    expect(channels[1]?.putKeys).toEqual([]);
    expect(session.takeKeyFileNotice()).toBeUndefined();

    // Mid-session withdrawal of item-2: key.remove runs immediately on channel 2, then ensureCurrent detects
    // openKeysEnv changed and reopens channel 3 with ONLY item-1 (no stale P1_KEY_FILE_NPM in env).
    granted.delete("item-2");
    const afterWithdraw = await ensure();
    expect(afterWithdraw.withoutFile.map((k) => k.itemId)).toEqual(["item-2"]);
    expect(channels[1]?.removedKeys).toHaveLength(1);
    expect(channels[1]?.removedKeys[0]).toContain("p1_key_file_npm");

    await session.ensureCurrent();
    expect(channels).toHaveLength(3);
    expect(channels[1]?.stops).toBe(1);
    expect(channels[2]?.openKeys.map((k) => k.env)).toEqual(["P1_KEY_FILE_GH"]);
    expect(channels[2]?.putKeys).toEqual([]);
    expect(session.takeKeyFileNotice()).toBeUndefined();

    await session.close();
    await pool.stopAll();
  });

  it("keeps Claude Code (shared adapter) on key.put even when the computer advertises open-keys", async () => {
    const { transport, channels } = createFakeTransport();
    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const sessionKey = "agent:robin:acp:claude-open-keys";
    holdKey(sessionKey, "claude");
    const session = await HarnessLiveSession.open({
      plan: {
        sessionKey,
        definition: sharedHarness(),
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: COMPUTER,
      },
      deps: makeDeps(transport, pool, {
        facts: () => ({ ...FACTS, openKeys: true, connection: "conn-1" }),
      }),
    });

    const written = await ensureRemoteHarnessKeyFiles({
      sessionKey,
      keys: [{ itemId: "item-1", env: "P1_KEY_FILE_GH", label: "GitHub" }],
      context: { actorId: "robin", role: "agent" } as never,
      service: {
        harnessHoldsUse: async () => true,
        resolveForRemoteHarnessKeyFile: async () => Buffer.from("claude-secret"),
      } as never,
    });
    expect(channels).toHaveLength(1);
    expect(channels[0]?.openKeys).toEqual([]);
    expect(channels[0]?.putKeys).toHaveLength(1);
    expect(written.environment.P1_KEY_FILE_GH).toContain("/tmp/keys/1/");

    await session.ensureCurrent();
    expect(session.takeKeyFileNotice()).toBeUndefined();

    await session.close();
    await pool.stopAll();
  });

  it("replaces a pending open-keys stream if Sidekick reconnects between staging and session open, and fails closed if sink was released before reopen", async () => {
    const { transport, channels } = createFakeTransport();
    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const sessionKey = "agent:robin:acp:codex-reconnect-race";
    holdKey(sessionKey, "codex");
    let connId = "conn-1";
    const keys = [{ itemId: "item-1", env: "P1_KEY_FILE_GH", label: "GitHub" }];
    const ensure = () =>
      ensureRemoteHarnessKeyFiles({
        sessionKey,
        keys,
        context: { actorId: "robin", role: "agent" } as never,
        service: {
          harnessHoldsUse: async () => true,
          resolveForRemoteHarnessKeyFile: async () => Buffer.from("secret-race"),
        } as never,
      });

    const session = await HarnessLiveSession.open({
      plan: {
        sessionKey,
        definition: perSessionHarness(),
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: COMPUTER,
      },
      deps: makeDeps(transport, pool, {
        facts: () => ({ ...FACTS, openKeys: true, connection: connId }),
        ensureKeyFiles: ensure,
      }),
    });

    // Stage keys on conn-1, then simulate Sidekick reconnecting to conn-2 before ensureCurrent opens the session.
    await ensure();
    expect(channels).toHaveLength(1);
    connId = "conn-2";
    await session.ensureCurrent();
    expect(channels).toHaveLength(2);
    expect(channels[0]?.stops).toBe(1);
    expect(channels[1]?.openKeys.map((k) => k.env)).toEqual(["P1_KEY_FILE_GH"]);

    // If the session is closed (releasing its remote sink), a subsequent reopen must fail closed rather than calling
    // ensureKeyFiles onto the gateway's local launcher path.
    const ensureSpy = vi.fn(ensure);
    (session as unknown as { deps: { ensureKeyFiles?: typeof ensure } }).deps.ensureKeyFiles = ensureSpy;
    await session.close();
    await expect(session.ensureCurrent()).rejects.toThrow(/remote key-file sink was released/u);
    expect(ensureSpy).not.toHaveBeenCalled();
    await pool.stopAll();
  });
});
