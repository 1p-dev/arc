import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureConfiguredAcpBindingSession } from "../../acp/persistent-bindings.lifecycle.js";
import { buildConfiguredAcpSessionKey } from "../../acp/persistent-bindings.types.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { readSessionOrigin } from "../../sessions/session-origin.js";
import { agentHandlers } from "./agent.js";
import { chatHandlers } from "./chat.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/**
 * T-1208 writer-side security gates:
 * - Only an operator-authenticated connection (`operator.admin`, no `client.internal`,
 *   no declared provenance) can open a new dashboard harness chat and record `messageOrigin: "operator"`.
 * - A non-operator connection (`operator.write` only), an internal/app connection, or a
 *   request carrying provenance cannot open one or stamp `operator`.
 * - A configured ACP channel binding (`ensureConfiguredAcpBindingSession` -> `initializeSession`)
 *   gets NO `messageOrigin` on its session row.
 */

const state = vi.hoisted(() => ({
  cfg: { acp: { enabled: true } } as PlayerOneConfig,
  initCalls: [] as Array<{ sessionKey: string; agent: string }>,
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => state.cfg,
}));

vi.mock("../../acp/control-plane/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../acp/control-plane/manager.js")>();
  return {
    ...actual,
    getAcpSessionManager: () => ({
      resolveSession: () => ({ kind: "none" as const, sessionKey: "" }),
      closeSession: vi.fn(async () => ({ runtimeClosed: false, metaCleared: false })),
      initializeSession: vi.fn(async (input: { cfg: PlayerOneConfig; sessionKey: string; agent: string }) => {
        state.initCalls.push({ sessionKey: input.sessionKey, agent: input.agent });
        const agentId = input.sessionKey.split(":")[1] ?? "robin";
        const storePath = resolveStorePath(input.cfg.session?.store, { agentId });
        await SessionStore.mutate(storePath, input.sessionKey, (existing) => ({
          ...existing,
          sessionId: existing?.sessionId ?? `sess-${input.sessionKey}`,
          updatedAt: existing?.updatedAt ?? 1_760_000_000_000,
          acp: {
            backend: "arc-harness",
            agent: input.agent,
            runtimeSessionName: input.sessionKey,
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1_760_000_000_000,
          },
        }));
      }),
    }),
  };
});

let tempDir = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-open-origin-gate-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = path.join(tempDir, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(tempDir, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  closePlayerOneDb();
  closeSessionsDb();
  setSessionsDbPathForTests(path.join(tempDir, "state", "sessions.db"));
  state.initCalls = [];
  await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), model: "anthropic/claude-opus-4-7" });
});

afterEach(() => {
  closePlayerOneDb();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function makeContext(): GatewayRequestHandlerOptions["context"] {
  return {
    dedupe: new Map(),
    logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    loadGatewayModelCatalog: vi.fn(async () => []),
  } as unknown as GatewayRequestHandlerOptions["context"];
}

describe("dashboard harness chat origin recording at gateway doors", () => {
  it("refuses a non-operator (operator.write only) connection on chat.send and records no origin", async () => {
    const key = "agent:robin:acp:11111111-1111-4111-8111-111111111111";
    const respond = vi.fn();
    await chatHandlers["chat.send"]({
      req: { type: "req", id: "1", method: "chat.send" },
      params: { sessionKey: key, message: "hi", idempotencyKey: "idem-write-only" },
      client: {
        connect: { role: "operator", scopes: ["operator.write"] },
      } as GatewayRequestHandlerOptions["client"],
      isWebchatConnect: () => false,
      respond,
      context: makeContext(),
    });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("teammate start"),
        details: { reason: "chat_start_refused" },
      }),
    );
    expect(state.initCalls).toEqual([]);
    expect(readSessionOrigin(key)).toBeUndefined();
  });

  it("refuses an internal connection on chat.send and records no origin", async () => {
    const key = "agent:robin:acp:22222222-2222-4222-8222-222222222222";
    const respond = vi.fn();
    await chatHandlers["chat.send"]({
      req: { type: "req", id: "2", method: "chat.send" },
      params: { sessionKey: key, message: "hi", idempotencyKey: "idem-internal" },
      client: {
        connect: { role: "operator", scopes: ["operator.admin", "operator.write"] },
        internal: { app: { appId: "third-party-app", scope: "standard" } },
      } as unknown as GatewayRequestHandlerOptions["client"],
      isWebchatConnect: () => false,
      respond,
      context: makeContext(),
    });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("teammate start"),
        details: { reason: "chat_start_refused" },
      }),
    );
    expect(state.initCalls).toEqual([]);
    expect(readSessionOrigin(key)).toBeUndefined();
  });

  it("refuses a non-operator connection and a provenance-bearing request on the agent RPC and records no origin", async () => {
    const keyWrite = "agent:robin:acp:33333333-3333-4333-8333-333333333333";
    const respondWrite = vi.fn();
    await agentHandlers.agent({
      req: { type: "req", id: "3", method: "agent" },
      params: { sessionKey: keyWrite, message: "hi", idempotencyKey: "idem-agent-write" },
      client: {
        connect: { role: "operator", scopes: ["operator.write"] },
      } as GatewayRequestHandlerOptions["client"],
      isWebchatConnect: () => false,
      respond: respondWrite,
      context: makeContext(),
    });
    expect(respondWrite).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("teammate start"),
        details: { reason: "chat_start_refused" },
      }),
    );
    expect(readSessionOrigin(keyWrite)).toBeUndefined();

    const keyProv = "agent:robin:acp:44444444-4444-4444-8444-444444444444";
    const respondProv = vi.fn();
    await agentHandlers.agent({
      req: { type: "req", id: "4", method: "agent" },
      params: {
        sessionKey: keyProv,
        message: "hi",
        idempotencyKey: "idem-agent-prov",
        inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
      },
      client: {
        connect: { role: "operator", scopes: ["operator.admin", "operator.write"] },
      } as GatewayRequestHandlerOptions["client"],
      isWebchatConnect: () => false,
      respond: respondProv,
      context: makeContext(),
    });
    expect(respondProv).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("teammate start"),
        details: { reason: "chat_start_refused" },
      }),
    );
    expect(state.initCalls).toEqual([]);
    expect(readSessionOrigin(keyProv)).toBeUndefined();
  });

  it("opens and records messageOrigin='operator' for an operator.admin dashboard connection on chat.send", async () => {
    const key = "agent:robin:acp:55555555-5555-4555-8555-555555555555";
    const respond = vi.fn();
    // Send a stop-only or fail-later request? `chat.send` opens the harness chat right at line 1500
    // before downstream execution; catch any downstream mock gaps after `openHarnessAgentChat` completes.
    await Promise.resolve(
      chatHandlers["chat.send"]({
        req: { type: "req", id: "5", method: "chat.send" },
        params: { sessionKey: key, message: "hello", idempotencyKey: "idem-admin-open" },
        client: {
          connect: { role: "operator", scopes: ["operator.admin", "operator.write"] },
        } as GatewayRequestHandlerOptions["client"],
        isWebchatConnect: () => true,
        respond,
        context: makeContext(),
      }),
    ).catch(() => undefined);

    expect(state.initCalls).toEqual([{ sessionKey: key, agent: "claude" }]);
    const storePath = resolveStorePath(state.cfg.session?.store, { agentId: "robin" });
    expect(SessionStore.get(storePath, key)?.messageOrigin).toBe("operator");
    expect(readSessionOrigin(key)).toBe("operator");
  });

  it("leaves a configured ACP channel binding without any messageOrigin", async () => {
    const spec = {
      channel: "telegram",
      accountId: "default",
      conversationId: "contact-chat-42",
      agentId: "robin",
      acpAgentId: "claude",
      mode: "persistent" as const,
    };
    const bindingKey = buildConfiguredAcpSessionKey(spec);
    const ensured = await ensureConfiguredAcpBindingSession({ cfg: state.cfg, spec });
    expect(ensured).toEqual({ ok: true, sessionKey: bindingKey });

    const storePath = resolveStorePath(state.cfg.session?.store, { agentId: "robin" });
    const row = SessionStore.get(storePath, bindingKey);
    expect(row?.acp?.agent).toBe("claude");
    expect(row?.messageOrigin).toBeUndefined();
    expect(readSessionOrigin(bindingKey)).toBeUndefined();
  });
});
