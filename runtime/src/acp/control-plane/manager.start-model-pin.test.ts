import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { HarnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import { writeHarnessChatModel } from "../../agents/harness-chat-model/write.js";
import { isOperatorModelPin } from "../../agents/routing/chosen-by.js";
import { createWhoamiTool } from "../../agents/tools/whoami-tool.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { resolveChatActivitySnapshot } from "../../gateway/server-methods/chat.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { resolveSessionStorePathForAcp } from "../runtime/session-meta.js";
import type { AcpRuntime } from "../runtime/types.js";
import type { HarnessEndpointDeps } from "./harness-endpoint.js";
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
    getCapabilities: vi.fn(async () => ({
      controls: ["session/set_mode" as const, "session/set_config_option" as const],
    })),
    setConfigOption: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    routesThroughEndpoint: () => true,
  };
}

function makeManager(
  opts: {
    runtime?: AcpRuntime;
    servedModels?: HarnessEndpointDeps["servedModels"];
  } = {},
): AcpSessionManager {
  const runtime = opts.runtime ?? makeRuntime();
  const servedModels = opts.servedModels ?? (async () => ({ main: "claude-opus-5-5", served: [] }));
  return new AcpSessionManager({
    ...DEFAULT_DEPS,
    requireRuntimeBackend: () => ({ id: "acpx", runtime }),
    harnessEndpoint: {
      ...DEFAULT_DEPS.harnessEndpoint,
      routingAccount: async () => "routes",
      wasRouted: async () => true,
      servedModels,
      ensureKey: async () => true,
      endKey: async () => {},
      ownSignInAccount: async () => undefined,
    },
    // A fresh start records its session target, and a machine-signed-in harness must name its paired computer there
    // (`sessions/session-target-start.ts`), so Antigravity's start answers with the agent's machine.
    harnessSessionStart: async ({ cwd, sessionKey }) => ({
      cwd,
      additionalDirectories: [],
      readOnly: false,
      ...(sessionKey.includes(":agy-pc:")
        ? { computer: { name: "pc", nodeId: "node-pc", reach: "folder" as const } }
        : {}),
    }),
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

beforeEach(async () => {
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  closePlayerOneDb();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-start-model-pin-"));
  setSessionsDbPathForTests(path.join(tempDir, "sessions.sqlite"));
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  setRuntimeConfigSnapshot(CFG);
  await setAgentHarness({
    ...defaultAgentHarnessRow("agy-pc", "antigravity"),
    machine: "pc",
    reach: "computer",
  });
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("who named the account in a harness chat's model", () => {
  const MODEL = "anthropic/claude-opus-5-5@anthropic:kept";
  const setDefault = async (model: string, modelSetBy: "operator" | "agent") =>
    await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), model, modelSetBy });

  /** A chat started on its agent's default, whose default changes, at its next turn after a restart. */
  async function turnAfterRestart(sessionKey: string, setBy: "operator" | "agent") {
    await setDefault(MODEL, setBy);
    const start = { cfg: CFG, sessionKey, agent: "claude", mode: "persistent" as const, model: MODEL };
    await makeManager().initializeSession(start);
    await setDefault("anthropic/claude-sonnet-5-5", "agent");
    resetHarnessSessionKeysForTests();
    const servedModels = vi.fn(async () => ({ main: "claude-opus-5-5", served: [] }));
    const turn = { cfg: CFG, sessionKey, text: "hi", mode: "prompt" as const, requestId: "r-1" };
    await makeManager({ servedModels }).runTurn(turn);
    return servedModels;
  }

  it("is kept on its row, so the operator's stays theirs after their default changed and Arc restarted", async () => {
    const sessionKey = "agent:robin:acp:operators-default";
    const servedModels = await turnAfterRestart(sessionKey, "operator");
    expect(readRow(sessionKey)?.acp?.modelAccount).toEqual({ model: MODEL, byPerson: true });
    expect(servedModels).toHaveBeenCalledWith(expect.objectContaining({ pinned: MODEL }));
    expect(servedModels).not.toHaveBeenCalledWith(expect.objectContaining({ pinnedNotByPerson: true }));
  });

  it("stays with the model a reset puts back, and is decided anew for another", async () => {
    await setDefault(MODEL, "operator");
    const sessionKey = "agent:robin:acp:reset";
    const manager = makeManager();
    await manager.initializeSession({ cfg: CFG, sessionKey, agent: "claude", mode: "persistent", model: MODEL });
    const modelAccount = readRow(sessionKey)?.acp?.modelAccount;
    expect(modelAccount).toEqual({ model: MODEL, byPerson: true });
    await setDefault("anthropic/claude-sonnet-5-5", "agent");
    // As a reset does: a start with no model, then the options it had.
    await manager.initializeSession({ cfg: CFG, sessionKey, agent: "claude", mode: "persistent" });
    await manager.updateSessionRuntimeOptions({ cfg: CFG, sessionKey, patch: { model: MODEL }, modelAccount });
    expect(readRow(sessionKey)?.acp?.modelAccount).toEqual(modelAccount);
    const other = "anthropic/claude-sonnet-5-5@anthropic:kept";
    await manager.updateSessionRuntimeOptions({ cfg: CFG, sessionKey, patch: { model: other }, modelAccount });
    expect(readRow(sessionKey)?.acp?.modelAccount).toBeUndefined();
  });

  it("stays an agent's too", async () => {
    const sessionKey = "agent:robin:acp:agents-default";
    const servedModels = await turnAfterRestart(sessionKey, "agent");
    expect(readRow(sessionKey)?.acp?.modelAccount).toEqual({ model: MODEL, byPerson: false });
    expect(servedModels).toHaveBeenCalledWith(expect.objectContaining({ pinned: MODEL, pinnedNotByPerson: true }));
  });
});

describe("a harness start for a chat with no session", () => {
  const sessionKey = "agent:robin:chat:no-session";
  const input = { cfg: CFG, sessionKey, agent: "claude", mode: "persistent", expectNoSession: true } as const;

  it("closes the harness and leaves the row alone when the chat got a session meanwhile", async () => {
    const { storePath } = resolveSessionStorePathForAcp({ sessionKey, cfg: CFG });
    const close = vi.fn(async () => {});
    const runtime: AcpRuntime = {
      ...makeRuntime(),
      ensureSession: async (ensured) => {
        await SessionStore.mutate(storePath, sessionKey, () => ({ sessionId: "arc-session", updatedAt: 1 }));
        return { sessionKey: ensured.sessionKey, backend: "acpx", runtimeSessionName: "late" };
      },
      close,
    };
    await expect(makeManager({ runtime }).initializeSession(input)).rejects.toThrow(
      "another message started this chat first",
    );
    expect(readRow(sessionKey)).toMatchObject({ sessionId: "arc-session" });
    expect(readRow(sessionKey)?.acp).toBeUndefined();
    expect(readRow(sessionKey)?.sessionTarget).toBeUndefined();
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ reason: "init-meta-failed" }));
  });

  it("writes the chat's session when it still has none", async () => {
    await makeManager().initializeSession(input);
    expect(readRow(sessionKey)).toMatchObject({ acp: { agent: "claude" }, sessionTarget: { kind: "harness" } });
  });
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

  it("records the rule a start's model is from, which closing the harness session keeps with the pin", async () => {
    const sessionKey = "agent:robin:acp:from-rule";
    const modelRule = { ruleId: "coding", when: [{ provider: "scope", value: "coding" }] };
    const manager = makeManager();
    await manager.initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "claude",
      mode: "persistent",
      model: "anthropic/claude-opus-5-5",
      pinModel: true,
      modelInitiatedBy: "rule",
      modelRule,
    });
    expect(await resolveChatActivitySnapshot(sessionKey, gatewayContext())).toMatchObject({
      modelOverride: "claude-opus-5-5",
      modelInitiatedBy: "rule",
      modelChosenBy: { by: "rule", ...modelRule },
      routeDecision: { source: "rule", label: "Rule: coding" },
    });

    await manager.closeSession({ cfg: CFG, sessionKey, reason: "manual-close", clearMeta: true });
    const row = readRow(sessionKey);
    expect(row?.acp).toBeUndefined();
    expect(row?.modelOverride).toBe("claude-opus-5-5");
    expect(isOperatorModelPin(row)).toBe(false);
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

  it("gives whoami the context its harness last reported, and says it isn't known before that", async () => {
    const sessionKey = "agent:robin:acp:context-report";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "claude",
      mode: "persistent",
      model: "anthropic/claude-opus-5-5",
      pinModel: true,
    });
    expect(await runWhoami(sessionKey)).toMatchObject({
      contextWindow: null,
      contextPct: null,
      contextBucket: "unknown",
      note: expect.stringContaining("Claude Code has not reported how much of its context is used"),
    });

    const { storePath } = resolveSessionStorePathForAcp({ sessionKey, cfg: CFG });
    await SessionStore.mutate(storePath, sessionKey, (entry) =>
      entry
        ? { ...entry, harnessContextFill: { at: 1_800_000_000_000, turns: 1, used: 600_000, size: 1_000_000 } }
        : undefined,
    );
    expect(await runWhoami(sessionKey)).toMatchObject({
      contextWindow: 1_000_000,
      contextPct: 60,
      contextBucket: "filling",
      note: expect.stringContaining("what Claude Code last reported (2027-01-15"),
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
    expect(row?.acp?.modelPinned).toBeUndefined();
    expect(row?.providerOverride).toBeUndefined();
    expect(row?.modelOverride).toBeUndefined();
    expect(row?.modelInitiatedBy).toBeUndefined();

    // whoami names the model the chat runs, picked or not. That it is nobody's pick is what the row above and the
    // composer below say.
    const who = await runWhoami(sessionKey);
    expect(who).toMatchObject({
      status: "ok",
      provider: "anthropic",
      model: "claude-opus-5-5",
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
    expect(row?.acp?.modelPinned).toBe(true);
    expect(row?.providerOverride).toBeUndefined();
    expect(row?.modelOverride).toBeUndefined();
  });

  it("persists pinModel and effortFromAgentDefault together at start", async () => {
    const sessionKey = "agent:robin:acp:pin-and-default-effort";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "claude",
      mode: "persistent",
      model: "anthropic/claude-opus-5-5",
      pinModel: true,
      effort: "high",
      effortFromAgentDefault: true,
    });

    const row = readRow(sessionKey);
    expect(row?.acp?.runtimeOptions?.model).toBe("anthropic/claude-opus-5-5");
    expect(row?.acp?.modelPinned).toBe(true);
    expect(row?.acp?.runtimeOptions?.backendExtras?.thought_level).toBe("high");
    expect(row?.acp?.effortFromAgentDefault).toBe(true);
    expect(row?.providerOverride).toBe("anthropic");
    expect(row?.modelOverride).toBe("claude-opus-5-5");
    expect(row?.modelInitiatedBy).toBeUndefined();
  });

  it("clears modelInitiatedBy 'agent' when an operator later picks a model", async () => {
    const sessionKey = "agent:agy-pc:acp:operator-takeover";
    await makeManager().initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "antigravity",
      mode: "persistent",
      model: "antigravity/gemini-4-neon",
      pinModel: true,
      modelInitiatedBy: "agent",
    });
    expect(readRow(sessionKey)?.modelInitiatedBy).toBe("agent");

    const models: HarnessChatModels = {
      agentId: "agy-pc",
      harness: "antigravity",
      models: ["antigravity/gemini-4-neon", "antigravity/gemini-4-pro"],
      source: "harness",
    };
    const { storePath } = resolveSessionStorePathForAcp({ sessionKey, cfg: CFG });
    await SessionStore.mutate(storePath, sessionKey, (current) => {
      if (!current) {
        return undefined;
      }
      const next = structuredClone(current);
      const outcome = writeHarnessChatModel({
        next,
        models,
        model: "antigravity/gemini-4-pro",
      });
      expect(outcome).toMatchObject({ kind: "applied", ref: "antigravity/gemini-4-pro" });
      return next;
    });

    const updated = readRow(sessionKey);
    expect(updated?.acp?.runtimeOptions?.model).toBe("antigravity/gemini-4-pro");
    expect(updated?.providerOverride).toBe("antigravity");
    expect(updated?.modelOverride).toBe("gemini-4-pro");
    expect(updated?.modelInitiatedBy).toBeUndefined();

    const composer = await resolveChatActivitySnapshot(sessionKey, gatewayContext());
    expect(composer).toMatchObject({
      providerOverride: "antigravity",
      modelOverride: "gemini-4-pro",
      modelInitiatedBy: null,
      modelChosenBy: { by: "you" },
    });
  });

  it("syncs the session pin on /acp model (setSessionConfigOption) and leaves it intact on non-model options", async () => {
    const sessionKey = "agent:agy-pc:acp:set-config-model";
    const manager = makeManager();
    await manager.initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "antigravity",
      mode: "persistent",
      model: "antigravity/gemini-4-neon",
      pinModel: true,
      modelInitiatedBy: "agent",
    });

    await manager.setSessionConfigOption({
      cfg: CFG,
      sessionKey,
      key: "thought_level",
      value: "high",
    });
    expect(readRow(sessionKey)).toMatchObject({
      providerOverride: "antigravity",
      modelOverride: "gemini-4-neon",
      modelInitiatedBy: "agent",
    });

    await manager.setSessionConfigOption({
      cfg: CFG,
      sessionKey,
      key: "model",
      value: "antigravity/gemini-4-pro",
    });

    const afterModel = readRow(sessionKey);
    expect(afterModel?.acp?.runtimeOptions?.model).toBe("antigravity/gemini-4-pro");
    expect(afterModel?.acp?.modelPinned).toBe(true);
    expect(afterModel?.providerOverride).toBe("antigravity");
    expect(afterModel?.modelOverride).toBe("gemini-4-pro");
    expect(afterModel?.modelInitiatedBy).toBeUndefined();

    const who = await runWhoami(sessionKey);
    expect(who).toMatchObject({
      status: "ok",
      provider: "antigravity",
      model: "gemini-4-pro",
    });

    const composer = await resolveChatActivitySnapshot(sessionKey, gatewayContext());
    expect(composer).toMatchObject({
      providerOverride: "antigravity",
      modelOverride: "gemini-4-pro",
      modelInitiatedBy: null,
      modelChosenBy: { by: "you" },
    });

    // On a harness with no list of its own, a bare model id without provider clears the stale pin rather than leaving the
    // old model pinned.
    const claudeKey = "agent:sam:acp:set-config-model";
    await manager.initializeSession({
      cfg: CFG,
      sessionKey: claudeKey,
      agent: "claude",
      mode: "persistent",
      model: "anthropic/claude-opus-5-5",
      pinModel: true,
      modelInitiatedBy: "agent",
    });
    expect(readRow(claudeKey)?.modelOverride).toBe("claude-opus-5-5");
    await manager.setSessionConfigOption({ cfg: CFG, sessionKey: claudeKey, key: "model", value: "sonnet" });
    const afterBare = readRow(claudeKey);
    expect(afterBare?.acp?.runtimeOptions?.model).toBe("sonnet");
    expect(afterBare?.providerOverride).toBeUndefined();
    expect(afterBare?.modelOverride).toBeUndefined();
    expect(afterBare?.modelInitiatedBy).toBeUndefined();
  });

  it("saves Antigravity's own ref for any model name given to /acp model and /acp set, in the session and the pin", async () => {
    const sessionKey = "agent:agy-pc:acp:set-config-own-ref";
    const manager = makeManager();
    await manager.initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "antigravity",
      mode: "persistent",
      model: "antigravity/gemini-4-neon",
      pinModel: true,
    });
    for (const [key, value, id] of [
      ["model", "anthropic/claude-opus-5-5", "claude-opus-5-5"],
      ["model", "google/gemini-4-carbon", "gemini-4-carbon"],
      ["Model", "anthropic/claude-opus-5-6", "claude-opus-5-6"],
      ["model", "gemini-4-hydrogen", "gemini-4-hydrogen"],
    ] as const) {
      await manager.setSessionConfigOption({ cfg: CFG, sessionKey, key, value });
      expect(readRow(sessionKey), value).toMatchObject({
        acp: { modelPinned: true, runtimeOptions: { model: `antigravity/${id}` } },
        providerOverride: "antigravity",
        modelOverride: id,
      });
    }
    await manager.updateSessionRuntimeOptions({
      cfg: CFG,
      sessionKey,
      patch: { model: "anthropic/claude-sonnet-5-5" },
    });
    expect(readRow(sessionKey)?.acp?.runtimeOptions?.model).toBe("antigravity/claude-sonnet-5-5");
  });

  it("clears providerOverride, modelOverride, and modelInitiatedBy on /acp reset-options", async () => {
    const sessionKey = "agent:agy-pc:acp:reset-options";
    const manager = makeManager();
    await manager.initializeSession({
      cfg: CFG,
      sessionKey,
      agent: "antigravity",
      mode: "persistent",
      model: "antigravity/gemini-4-neon",
      pinModel: true,
      modelInitiatedBy: "agent",
    });

    await manager.resetSessionRuntimeOptions({ cfg: CFG, sessionKey });

    const resetRow = readRow(sessionKey);
    expect(resetRow?.acp?.runtimeOptions).toBeUndefined();
    expect(resetRow?.acp?.modelPinned).toBeUndefined();
    expect(resetRow?.providerOverride).toBeUndefined();
    expect(resetRow?.modelOverride).toBeUndefined();
    expect(resetRow?.modelInitiatedBy).toBeUndefined();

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
});
