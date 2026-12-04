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
};

function createFakeTransport(behavior: FakeAdapterBehavior = {}) {
  const channels: OpenedChannelRecord[] = [];
  let nextChannelId = 0;

  const transport: AcpTransport = {
    open: async () => {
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
      const record: OpenedChannelRecord = {
        id,
        stops: 0,
        events: [],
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
          putKey: async (name) => `/tmp/keys/${id}/${name}`,
          removeKey: async () => true,
        },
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

function makeDeps(transport: AcpTransport, pool: HarnessConnectionPool) {
  return {
    connect: (params: Parameters<HarnessConnectionPool["connect"]>[0]) => pool.connect(params),
    release: (connection: Parameters<HarnessConnectionPool["release"]>[0], poolKey: string | undefined) =>
      pool.release(connection, poolKey),
    arcMcp: async () => ({ servers: () => [], env: {} }),
    sharedProcessCwd: () => "/tmp/shared",
    computer: {
      transport: () => transport,
      facts: () => FACTS,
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
});
