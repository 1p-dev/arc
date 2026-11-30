import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWhoamiTool } from "../../agents/tools/whoami-tool.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { resolveChatActivitySnapshot } from "../../gateway/server-methods/chat.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { resolveSessionStorePathForAcp } from "../runtime/session-meta.js";
import type { AcpRuntime } from "../runtime/types.js";
import { AcpSessionManager } from "./manager.js";
import { DEFAULT_DEPS } from "./manager.types.js";

/**
 * Starting a harness chat with an explicit model writes the same session pin
 * (`providerOverride`/`modelOverride`, plus `modelInitiatedBy` when set) as a
 * later model change (`agents/harness-chat-model/write.ts`), beside
 * `acp.runtimeOptions.model`, so `whoami` and the composer's activity state
 * report the started model immediately (T-adc7af567858). A start without an
 * explicit model leaves the pin unset, even when the agent's row has a default.
 */

vi.mock("../../agents/auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: false,
    sources: [],
    providers: [],
    accountOrder: {},
    lastGood: {},
  }),
}));
vi.mock("../../agents/auth-profiles/account-identity.js", () => ({
  backfillAccountProfiles: async () => undefined,
}));
vi.mock("../../agents/tools/model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/model-routing-status.js")>()),
  readRoutingUnavailableModels: async () => [],
}));
vi.mock("../../agents/tools/session-effort.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/session-effort.js")>()),
  getResolvedSessionEffort: async () => null,
}));
vi.mock("./harness-mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-mcp.js")>()),
  connectHarnessSessionMcp: () => undefined,
  disconnectHarnessSessionMcp: () => undefined,
}));

const CFG: PlayerOneConfig = {
  acp: { enabled: true, backend: "acpx" },
  session: { mainKey: "main" },
};

let tempDir = "";

function makeRuntime(): AcpRuntime {
  return {
    ensureSession: vi.fn(async (input) => ({
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `${input.sessionKey}:runtime`,
    })),
    runTurn: vi.fn(async function* () {
      yield { type: "done" as const };
    }),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    routesThroughEndpoint: () => true,
  };
}

function makeManager(): AcpSessionManager {
  const runtime = makeRuntime();
  return new AcpSessionManager({
    ...DEFAULT_DEPS,
    requireRuntimeBackend: () => ({ id: "acpx", runtime }),
    harnessEndpoint: {
      ...DEFAULT_DEPS.harnessEndpoint,
      routingAccount: async () => "routes",
      wasRouted: async () => true,
      servedModels: async () => ({ main: "claude-opus-5-5", served: [] }),
      ensureKey: async () => true,
      endKey: async () => {},
      ownSignInAccount: async () => undefined,
    },
    harnessSessionStart: async ({ cwd }) => ({ cwd, additionalDirectories: [], readOnly: false }),
    // Antigravity runs on its own sign-in on a paired computer, so its start requires a machine on the agent's row.
    harnessAgentRouting: async (sessionKey) => (sessionKey.includes(":agy-pc:") ? { machine: "pc" } : undefined),
  });
}

function gatewayContext(): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function runWhoami(sessionKey: string): Promise<Record<string, unknown>> {
  const tool = createWhoamiTool({ sessionKey });
  return (await (tool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)(
    "call",
    {},
  )) as Record<string, unknown>;
}

function readRow(sessionKey: string) {
  const { storePath } = resolveSessionStorePathForAcp({ sessionKey, cfg: CFG });
  return SessionStore.get(storePath, sessionKey);
}

beforeEach(() => {
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-start-model-pin-"));
  setSessionsDbPathForTests(path.join(tempDir, "sessions.sqlite"));
  setRuntimeConfigSnapshot(CFG);
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("harness chat start model pin", () => {
  it("writes the session pin at start for an explicit teammate model, so whoami and composer read it", async () => {
    const sessionKey = "agent:agy-pc:acp:explicit-teammate";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "antigravity",
      mode: "persistent",
      model: "antigravity/gemini-4-neon",
      pinModel: true,
      modelInitiatedBy: "agent",
    });

    const row = readRow(sessionKey);
    expect(row?.acp?.runtimeOptions?.model).toBe("antigravity/gemini-4-neon");
    expect(row?.providerOverride).toBe("antigravity");
    expect(row?.modelOverride).toBe("gemini-4-neon");
    expect(row?.modelInitiatedBy).toBe("agent");

    const who = await runWhoami(sessionKey);
    expect(who).toMatchObject({
      status: "ok",
      provider: "antigravity",
      model: "gemini-4-neon",
    });

    const composer = await resolveChatActivitySnapshot(sessionKey, gatewayContext());
    expect(composer).toMatchObject({
      providerOverride: "antigravity",
      modelOverride: "gemini-4-neon",
      modelInitiatedBy: "agent",
      modelChosenBy: { by: "agent" },
    });
  });

  it("writes an operator pin when started with an explicit model and no modelInitiatedBy", async () => {
    const sessionKey = "agent:robin:acp:explicit-operator";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "claude",
      mode: "persistent",
      model: "anthropic/claude-opus-5-5",
      pinModel: true,
    });

    const row = readRow(sessionKey);
    expect(row?.acp?.runtimeOptions?.model).toBe("anthropic/claude-opus-5-5");
    expect(row?.providerOverride).toBe("anthropic");
    expect(row?.modelOverride).toBe("claude-opus-5-5");
    expect(row?.modelInitiatedBy).toBeUndefined();

    const who = await runWhoami(sessionKey);
    expect(who).toMatchObject({
      status: "ok",
      provider: "anthropic",
      model: "claude-opus-5-5",
    });

    const composer = await resolveChatActivitySnapshot(sessionKey, gatewayContext());
    expect(composer).toMatchObject({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      modelInitiatedBy: null,
      modelChosenBy: { by: "you" },
    });
  });

  it("preserves nested provider/model slashes on the pin, matching a later model change", async () => {
    const sessionKey = "agent:robin:acp:explicit-nested";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "claude",
      mode: "persistent",
      model: "openrouter/anthropic/claude-sonnet-4",
      pinModel: true,
      modelInitiatedBy: "agent",
    });

    const row = readRow(sessionKey);
    expect(row?.providerOverride).toBe("openrouter");
    expect(row?.modelOverride).toBe("anthropic/claude-sonnet-4");
  });

  it("writes no pin when started without a model, leaving whoami and composer as today", async () => {
    const sessionKey = "agent:agy-pc:acp:no-model";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "antigravity",
      mode: "persistent",
    });

    const row = readRow(sessionKey);
    expect(row?.acp?.runtimeOptions?.model).toBeUndefined();
    expect(row?.providerOverride).toBeUndefined();
    expect(row?.modelOverride).toBeUndefined();
    expect(row?.modelInitiatedBy).toBeUndefined();

    const who = await runWhoami(sessionKey);
    expect(who).toMatchObject({
      status: "ok",
      provider: null,
      model: null,
    });

    const composer = await resolveChatActivitySnapshot(sessionKey, gatewayContext());
    expect(composer).toMatchObject({
      providerOverride: null,
      modelOverride: null,
      modelInitiatedBy: null,
      modelChosenBy: null,
    });
  });

  it("writes no pin when an agent default model is supplied without pinModel", async () => {
    const sessionKey = "agent:robin:acp:agent-default";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "claude",
      mode: "persistent",
      model: "anthropic/claude-opus-5-5",
    });

    const row = readRow(sessionKey);
    expect(row?.acp?.runtimeOptions?.model).toBe("anthropic/claude-opus-5-5");
    expect(row?.providerOverride).toBeUndefined();
    expect(row?.modelOverride).toBeUndefined();
    expect(row?.modelInitiatedBy).toBeUndefined();

    const who = await runWhoami(sessionKey);
    expect(who).toMatchObject({
      status: "ok",
      provider: null,
      model: null,
    });

    const composer = await resolveChatActivitySnapshot(sessionKey, gatewayContext());
    expect(composer).toMatchObject({
      providerOverride: null,
      modelOverride: null,
      modelInitiatedBy: null,
      modelChosenBy: null,
    });
  });

  it("writes no broken pin when pinModel is given a bare model id without a provider", async () => {
    const sessionKey = "agent:agy-pc:acp:bare-ref";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "antigravity",
      mode: "persistent",
      model: "gemini-4-neon",
      pinModel: true,
    });

    const row = readRow(sessionKey);
    expect(row?.acp?.runtimeOptions?.model).toBe("gemini-4-neon");
    expect(row?.providerOverride).toBeUndefined();
    expect(row?.modelOverride).toBeUndefined();
  });
});
