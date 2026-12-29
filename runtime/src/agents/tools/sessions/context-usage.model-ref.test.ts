import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionIndexUsageRow } from "../../../chat-catalog/session-index.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
  type GatewayClientId,
  type GatewayClientMode,
} from "../../../gateway/protocol/client-info.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "../../../gateway/server-methods/types.js";

const state = vi.hoisted(() => ({
  meta: null as SessionEntry | null,
  usageRow: null as SessionIndexUsageRow | null,
}));

vi.mock("../../../chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../chat-catalog/session-index.js")>()),
  sessionIndexGetUsage: vi.fn(() => state.usageRow),
}));

vi.mock("../../../sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-files.js")>()),
  loadSessionMeta: vi.fn(async () => state.meta),
}));

const { getSessionContextUsage, recordSessionCompactionPolicy } = await import("../../../sessions/context-usage.js");
const { sessionIndexHandlers } = await import("../../../gateway/server-methods/session-index.js");
const { createContextUsageTool, invalidateContextUsageCache } = await import("./context-usage.js");

const SESSION_KEY = "agent:main:sandbox:visitor-1";
const SESSION_ID = "sid-context-model-ref";

function makeUsageRow(overrides: Partial<SessionIndexUsageRow> = {}): SessionIndexUsageRow {
  return {
    sessionId: SESSION_ID,
    inputTokens: 120_000,
    lastTurnPromptTokens: 40_000,
    contextProjectionSource: null,
    usageSchemaVersion: 1,
    lastTurnInputTokens: 1_000,
    lastTurnOutputTokens: 250,
    lastTurnCacheReadTokens: 39_000,
    lastTurnCacheWriteTokens: 0,
    sinceCompactionInputTokens: 1_000,
    sinceCompactionOutputTokens: 250,
    sinceCompactionCacheReadTokens: 39_000,
    sinceCompactionCacheWriteTokens: 0,
    sinceCompactionTurnCount: 1,
    ...overrides,
  };
}

function makeClient(params: {
  id: GatewayClientId;
  mode: GatewayClientMode;
  role: string;
  scopes: string[];
  allowMessageOrigin?: boolean;
}): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: {
        id: params.id,
        version: "1.0.0",
        platform: "linux",
        mode: params.mode,
      },
      role: params.role,
      scopes: params.scopes,
    },
    ...(params.allowMessageOrigin ? { internal: { allowMessageOrigin: true } } : {}),
  };
}

async function callContextUsageRpc(client: GatewayClient | null): Promise<{ ok: boolean; payload: unknown }> {
  const handler = sessionIndexHandlers["session_index.context_usage"];
  if (!handler) {
    throw new Error("session_index.context_usage handler missing");
  }
  let response: { ok: boolean; payload: unknown } | undefined;
  const opts: GatewayRequestHandlerOptions = {
    req: { type: "req", id: "req-1", method: "session_index.context_usage", params: { sessionKey: SESSION_KEY } },
    params: { sessionKey: SESSION_KEY },
    client,
    isWebchatConnect: () => false,
    respond: (ok, payload) => {
      response = { ok, payload };
    },
    context: {} as GatewayRequestContext,
  };
  await handler(opts);
  if (!response) {
    throw new Error("session_index.context_usage did not respond");
  }
  return response;
}

beforeEach(() => {
  state.meta = null;
  state.usageRow = makeUsageRow();
  invalidateContextUsageCache(SESSION_KEY);
  recordSessionCompactionPolicy({ sessionKey: SESSION_KEY, sessionId: "" });
});

describe("context usage model reference normalization", () => {
  it("strips trailing account selectors across getSessionContextUsage and oc_context_usage while preserving compaction matching", async () => {
    state.meta = {
      sessionId: SESSION_ID,
      updatedAt: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6@anthropic:work@example.com",
      modelProvider: "anthropic",
      model: "claude-sonnet-4-6@anthropic:acct/team",
      usageModelProvider: "anthropic",
      usageModel: "claude-sonnet-4-6@anthropic:work",
      authProfileOverride: "anthropic:work",
      contextTokens: 200_000,
    };
    recordSessionCompactionPolicy({
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      contextWindowTokens: 200_000,
      warningBoundaryTokens: 160_000,
      compactionTriggerTokens: 180_000,
    });

    const raw = await getSessionContextUsage(SESSION_KEY);
    expect(raw).toMatchObject({
      model: "claude-sonnet-4-6",
      modelOverride: "claude-sonnet-4-6",
      usageModel: "claude-sonnet-4-6",
      authProfileId: "anthropic:work",
      measuredOnEffective: true,
      contextWindow: 200_000,
      contextWindowSource: "usage-model-policy",
    });

    const tool = createContextUsageTool({ sessionKey: SESSION_KEY });
    const first = await tool.execute("call-1", {});
    const cached = await tool.execute("call-2", {});
    for (const answer of [first, cached]) {
      expect(answer).toMatchObject({
        status: "ok",
        model: "claude-sonnet-4-6",
        modelOverride: "claude-sonnet-4-6",
        usageModel: "claude-sonnet-4-6",
      });
      expect(answer).not.toHaveProperty("authProfileId");
      expect(answer).not.toHaveProperty("sessionKey");
      expect(JSON.stringify(answer)).not.toContain("anthropic:work");
      expect(JSON.stringify(answer)).not.toContain("acct/team");
    }
    expect(first).toMatchObject({ cached: false });
    expect(cached).toMatchObject({ cached: true });
  });

  it("keeps @YYYYMMDD model versions and @scope/ segments intact while stripping trailing account selectors", async () => {
    state.meta = {
      sessionId: SESSION_ID,
      updatedAt: 1,
      providerOverride: "custom",
      modelOverride: "vertex-ai_claude-haiku-4-5@20251001@custom:work",
      modelProvider: "openai",
      model: "@cf/openai/gpt-oss-20b@openai:team/acct",
      usageModelProvider: "custom",
      usageModel: "vertex-ai_claude-haiku-4-5@20251001",
      contextTokens: 200_000,
    };

    const answer = await createContextUsageTool({ sessionKey: SESSION_KEY }).execute("call-versions", {});
    expect(answer).toMatchObject({
      status: "ok",
      modelOverride: "vertex-ai_claude-haiku-4-5@20251001",
      model: "@cf/openai/gpt-oss-20b",
      usageModel: "vertex-ai_claude-haiku-4-5@20251001",
    });
  });

  it("keeps authProfileId on session_index.context_usage for owner and internal callers and clears it for non-owner callers", async () => {
    state.meta = {
      sessionId: SESSION_ID,
      updatedAt: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6@anthropic:work",
      modelProvider: "anthropic",
      model: "claude-sonnet-4-6@anthropic:work",
      usageModelProvider: "anthropic",
      usageModel: "claude-sonnet-4-6@anthropic:work",
      authProfileOverride: "anthropic:work",
      contextTokens: 200_000,
    };

    const ownerClient = makeClient({
      id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
      mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
    });
    const internalClient = makeClient({
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      mode: GATEWAY_CLIENT_MODES.BACKEND,
      role: "operator",
      scopes: ["operator.write"],
      allowMessageOrigin: true,
    });
    const nonOwnerClient = makeClient({
      id: GATEWAY_CLIENT_IDS.IOS_APP,
      mode: GATEWAY_CLIENT_MODES.UI,
      role: "operator",
      scopes: ["operator.write"],
    });

    const ownerRes = await callContextUsageRpc(ownerClient);
    expect(ownerRes).toMatchObject({
      ok: true,
      payload: {
        model: "claude-sonnet-4-6",
        modelOverride: "claude-sonnet-4-6",
        usageModel: "claude-sonnet-4-6",
        authProfileId: "anthropic:work",
      },
    });

    const internalRes = await callContextUsageRpc(internalClient);
    expect(internalRes).toMatchObject({
      ok: true,
      payload: {
        model: "claude-sonnet-4-6",
        modelOverride: "claude-sonnet-4-6",
        usageModel: "claude-sonnet-4-6",
        authProfileId: "anthropic:work",
      },
    });

    const nonOwnerRes = await callContextUsageRpc(nonOwnerClient);
    expect(nonOwnerRes).toMatchObject({
      ok: true,
      payload: {
        model: "claude-sonnet-4-6",
        modelOverride: "claude-sonnet-4-6",
        usageModel: "claude-sonnet-4-6",
        authProfileId: null,
      },
    });
    expect(JSON.stringify(nonOwnerRes.payload)).not.toContain("anthropic:work");
  });

  it("strips account selectors containing both slashes and @ signs across tool and RPC surfaces", async () => {
    state.meta = {
      sessionId: SESSION_ID,
      updatedAt: 1,
      providerOverride: "custom",
      modelOverride: "vertex-ai_claude-haiku-4-5@20251001@anthropic:team/alice@example.com",
      modelProvider: "openai",
      model: "@cf/openai/gpt-oss-20b@openai:team/bob@example.com",
      usageModelProvider: "anthropic",
      usageModel: "claude-sonnet-4-6@anthropic:team/carol@example.com[high]",
      authProfileOverride: "anthropic:team/alice@example.com",
      contextTokens: 200_000,
    };

    const raw = await getSessionContextUsage(SESSION_KEY);
    expect(raw).toMatchObject({
      modelOverride: "vertex-ai_claude-haiku-4-5@20251001",
      model: "@cf/openai/gpt-oss-20b",
      usageModel: "claude-sonnet-4-6[high]",
    });

    const toolAnswer = await createContextUsageTool({ sessionKey: SESSION_KEY }).execute("call-slash-at", {});
    expect(toolAnswer).toMatchObject({
      status: "ok",
      modelOverride: "vertex-ai_claude-haiku-4-5@20251001",
      model: "@cf/openai/gpt-oss-20b",
      usageModel: "claude-sonnet-4-6[high]",
    });
    expect(JSON.stringify(toolAnswer)).not.toContain("team/alice");
    expect(JSON.stringify(toolAnswer)).not.toContain("team/bob");
    expect(JSON.stringify(toolAnswer)).not.toContain("team/carol");

    const nonOwnerClient = makeClient({
      id: GATEWAY_CLIENT_IDS.IOS_APP,
      mode: GATEWAY_CLIENT_MODES.UI,
      role: "operator",
      scopes: ["operator.write"],
    });
    const rpcRes = await callContextUsageRpc(nonOwnerClient);
    expect(rpcRes).toMatchObject({
      ok: true,
      payload: {
        modelOverride: "vertex-ai_claude-haiku-4-5@20251001",
        model: "@cf/openai/gpt-oss-20b",
        usageModel: "claude-sonnet-4-6[high]",
        authProfileId: null,
      },
    });
    expect(JSON.stringify(rpcRes.payload)).not.toContain("team/alice");
    expect(JSON.stringify(rpcRes.payload)).not.toContain("team/bob");
    expect(JSON.stringify(rpcRes.payload)).not.toContain("team/carol");
  });

  it("drops custom trailing brackets on profile ids while preserving validated chain brackets and model variants", async () => {
    state.meta = {
      sessionId: SESSION_ID,
      updatedAt: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-6[1m]@anthropic:acme[prod]",
      modelProvider: "anthropic",
      model: "claude-sonnet-4-6@anthropic:team[staging]",
      usageModelProvider: "anthropic",
      usageModel: "claude-sonnet-4-6@anthropic:work[low,harness=claude]",
      authProfileOverride: "anthropic:acme[prod]",
      contextTokens: 200_000,
    };

    const raw = await getSessionContextUsage(SESSION_KEY);
    expect(raw).toMatchObject({
      modelOverride: "claude-opus-4-6[1m]",
      model: "claude-sonnet-4-6",
      usageModel: "claude-sonnet-4-6[low,harness=claude]",
    });

    const toolAnswer = await createContextUsageTool({ sessionKey: SESSION_KEY }).execute("call-custom-bracket", {});
    expect(toolAnswer).toMatchObject({
      status: "ok",
      modelOverride: "claude-opus-4-6[1m]",
      model: "claude-sonnet-4-6",
      usageModel: "claude-sonnet-4-6[low,harness=claude]",
    });
    expect(JSON.stringify(toolAnswer)).not.toContain("[prod]");
    expect(JSON.stringify(toolAnswer)).not.toContain("[staging]");

    const nonOwnerClient = makeClient({
      id: GATEWAY_CLIENT_IDS.IOS_APP,
      mode: GATEWAY_CLIENT_MODES.UI,
      role: "operator",
      scopes: ["operator.write"],
    });
    const rpcRes = await callContextUsageRpc(nonOwnerClient);
    expect(rpcRes).toMatchObject({
      ok: true,
      payload: {
        modelOverride: "claude-opus-4-6[1m]",
        model: "claude-sonnet-4-6",
        usageModel: "claude-sonnet-4-6[low,harness=claude]",
        authProfileId: null,
      },
    });
    expect(JSON.stringify(rpcRes.payload)).not.toContain("[prod]");
    expect(JSON.stringify(rpcRes.payload)).not.toContain("[staging]");
  });
});
