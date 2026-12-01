// Player One AI (A-1201-11, A4): servedModel captured on all four wires for
// player-one-provider, kept out of every visible surface for plan accounts,
// and kept verbatim for a customer's own cliproxy router and manual keys.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_PROVIDER_BASE_URL } from "../../../extensions/player-one-provider/index.js";
import { PLAYER_ONE_AI_MODEL_ID, PLAYER_ONE_PLAN_PROVIDER_ID } from "../../canon/player-one-plans.js";
import { sanitizeChatHistoryMessages } from "../../gateway/chat-history-policy.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "../../gateway/usage-db/database.js";
import { recordSessionTurn } from "../../gateway/usage-db/session-turns.js";
import { listUsageEvents, listUsageRollups, summariseCostUsageRollups } from "../../gateway/usage-db/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { mapTranscriptEntryForDebug } from "../../sessions/transcript-read.js";
import { getApiProvider, registerBuiltInApiProviders } from "../pi-api-registry.js";
import { sanitizeHistoryMessage } from "../tools/sessions-history-format.js";

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: true,
    sources: ["profile:player-one-provider:plan-trial"],
    providers: [
      {
        id: "player-one-provider:plan-trial",
        provider: "player-one-provider",
        type: "api_key",
        source: "profile",
        customName: "Player One · Trial",
        billing: "included",
      },
    ],
    accountOrder: {},
    lastGood: { "player-one-provider": "player-one-provider:plan-trial" },
  }),
}));
vi.mock("../auth-profiles/account-identity.js", () => ({ backfillAccountProfiles: async () => undefined }));
vi.mock("../tools/model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/model-routing-status.js")>()),
  readRoutingUnavailableModels: async () => [],
}));
vi.mock("../tools/account-usage-load.js", () => ({
  readAccountUsage: () => () => ({ reported: false as const, reason: "test-fixture" }),
}));

const { createWhoamiTool } = await import("../tools/whoami-tool.js");
import {
  applyPlayerOnePlanModel,
  type PlayerOnePlanModelFacts,
  playerOnePlanWireModelId,
} from "./player-one-plan-models.js";
import {
  carryInternalServedModel,
  normaliseServedModelName,
  readInternalServedModel,
  rememberInternalServedModel,
  shouldMaskServedModel,
} from "./served-model-capture.js";

const P1 = PLAYER_ONE_PLAN_PROVIDER_ID;
const KEY = "p1-served-model-fixture-key"; // secret-scan-ok: inert fixture, never leaves the test
const CONTEXT = { messages: [{ role: "user" as const, content: "Say pong", timestamp: 0 }] };

let usageDir = "";

beforeEach(() => {
  usageDir = mkdtempSync(join(tmpdir(), "p1-served-model-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", usageDir);
  vi.stubEnv("PLAYER_ONE_AGENT_DIR", usageDir);
  setPlayerOneDbPathForTests(join(usageDir, "1p.db"));
  migratePlayerOneDb(getPlayerOneDb());
  setUsageDbPathForTests(join(usageDir, "usage.db"));
  registerBuiltInApiProviders();
});

afterEach(() => {
  applyPlayerOnePlanModel(undefined);
  closeUsageDb();
  setUsageDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(usageDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function buildModel(provider: string, id: string, api: Api, baseUrl: string): Model<Api> {
  return {
    id,
    name: id === PLAYER_ONE_AI_MODEL_ID ? "Player One AI" : id,
    api,
    provider,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 1024,
  } as Model<Api>;
}

/** Build an authentic SSE response body for each of the four wires, answering with `servedModel`. */
function sseResponseForWire(api: Api, servedModel: string, responseId: string): Response {
  let sse: string;
  if (api === "anthropic-messages") {
    sse = [
      `event: message_start`,
      `data: ${JSON.stringify({
        type: "message_start",
        message: {
          id: responseId,
          type: "message",
          role: "assistant",
          model: servedModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 1 },
        },
      })}`,
      ``,
      `event: content_block_start`,
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
      ``,
      `event: content_block_delta`,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } })}`,
      ``,
      `event: content_block_stop`,
      `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
      ``,
      `event: message_delta`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })}`,
      ``,
      `event: message_stop`,
      `data: ${JSON.stringify({ type: "message_stop" })}`,
      ``,
      ``,
    ].join("\n");
  } else if (api === "openai-responses") {
    sse = [
      `event: response.created`,
      `data: ${JSON.stringify({
        type: "response.created",
        response: { id: responseId, object: "response", status: "in_progress", model: servedModel, output: [] },
      })}`,
      ``,
      `event: response.output_item.added`,
      `data: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
      })}`,
      ``,
      `event: response.output_text.delta`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "pong" })}`,
      ``,
      `event: response.output_item.done`,
      `data: ${JSON.stringify({
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "pong", annotations: [] }],
        },
      })}`,
      ``,
      `event: response.completed`,
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: responseId,
          object: "response",
          status: "completed",
          model: servedModel,
          output: [],
          usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
        },
      })}`,
      ``,
      ``,
    ].join("\n");
  } else if (api === "google-generative-ai") {
    sse = [
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "pong" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 },
        modelVersion: servedModel,
        responseId,
      })}`,
      ``,
      ``,
    ].join("\n");
  } else {
    // openai-completions
    sse = [
      `data: ${JSON.stringify({
        id: responseId,
        object: "chat.completion.chunk",
        created: 1_700_000_000,
        model: servedModel,
        choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }],
      })}`,
      ``,
      `data: ${JSON.stringify({
        id: responseId,
        object: "chat.completion.chunk",
        created: 1_700_000_000,
        model: servedModel,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      })}`,
      ``,
      `data: [DONE]`,
      ``,
      ``,
    ].join("\n");
  }
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function readDbTurnRows(): Array<{ event_key: string; model: string; served_model: string | null }> {
  return getUsageDb().prepare("SELECT event_key, model, served_model FROM usage_events ORDER BY id").all() as Array<{
    event_key: string;
    model: string;
    served_model: string | null;
  }>;
}

const FOUR_WIRES: Array<{
  api: PlayerOnePlanModelFacts["wire"] & Api;
  baseUrl: string;
  planRef: string;
  manualModelId: string;
  servedName: string;
}> = [
  {
    api: "anthropic-messages",
    baseUrl: PLAYER_ONE_PROVIDER_BASE_URL,
    planRef: "anthropic/claude-haiku-5-5",
    manualModelId: "claude-haiku-5-5",
    servedName: "claude-haiku-5-5-served-wire",
  },
  {
    api: "openai-responses",
    baseUrl: `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`,
    planRef: "openai/gpt-6-luna",
    manualModelId: "gpt-6-luna",
    servedName: "gpt-6-luna-served-wire",
  },
  {
    api: "openai-completions",
    baseUrl: `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`,
    planRef: "house-model-7",
    manualModelId: "house-model-7",
    servedName: "house-model-7-served-wire",
  },
  {
    api: "google-generative-ai",
    baseUrl: `${PLAYER_ONE_PROVIDER_BASE_URL}/v1beta`,
    planRef: "google/gemini-4-neon",
    manualModelId: "gemini-4-neon",
    servedName: "gemini-4-neon-served-wire",
  },
];

describe("Player One AI plan row: servedModel recorded internally, real id never shown", () => {
  it.each(FOUR_WIRES)(
    "on $api records $servedName in usage_events.served_model while keeping it out of the message, UI and tools",
    async ({ api, baseUrl, planRef, servedName }) => {
      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: planRef, wire: api, tools: [] },
      });
      const wireId = playerOnePlanWireModelId({ provider: P1, id: PLAYER_ONE_AI_MODEL_ID })!;
      expect(wireId).not.toBe(PLAYER_ONE_AI_MODEL_ID);

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => sseResponseForWire(api, servedName, `resp-${api}`)),
      );

      const stream = getApiProvider(api)!.stream(buildModel(P1, PLAYER_ONE_AI_MODEL_ID, api, baseUrl), CONTEXT, {
        apiKey: KEY,
      });
      const seenEvents: unknown[] = [];
      for await (const event of stream) {
        // Every streamed partial/done event must stay free of responseModel and the real model id.
        expect(JSON.stringify(event)).not.toContain(servedName);
        expect(JSON.stringify(event)).not.toContain(wireId);
        seenEvents.push(event);
      }
      expect(seenEvents.length).toBeGreaterThan(0);

      const message = await stream.result();
      expect(message.model).toBe(PLAYER_ONE_AI_MODEL_ID);
      expect(message.responseModel).toBeUndefined();
      expect("responseModel" in message).toBe(false);
      expect(JSON.stringify(message)).not.toContain(servedName);
      expect(JSON.stringify(message)).not.toContain(wireId);

      // Turn record: usage_events.model stays player-one-ai, internal served_model keeps the wire's answer.
      expect(
        recordSessionTurn({
          sessionKey: "agent:main:main",
          messageId: `msg-${api}`,
          message,
        }),
      ).toBe(true);
      expect(readDbTurnRows()).toEqual([
        { event_key: `turn:msg-${api}`, model: PLAYER_ONE_AI_MODEL_ID, served_model: servedName },
      ]);

      // Visible usage surfaces (usage.log, usage.summary, usage.cost) never show the real model id.
      const logPage = listUsageEvents({ source: "session-turn" });
      expect(logPage.events).toHaveLength(1);
      expect(logPage.events[0]?.model).toBe(PLAYER_ONE_AI_MODEL_ID);
      expect(JSON.stringify(logPage)).not.toContain(servedName);
      expect(JSON.stringify(logPage)).not.toContain(wireId);

      const now = Date.now();
      const rollups = listUsageRollups({ startMs: now - 86_400_000, endMs: now + 86_400_000, source: "session-turn" });
      expect(rollups[0]?.model).toBe(PLAYER_ONE_AI_MODEL_ID);
      expect(JSON.stringify(rollups)).not.toContain(servedName);

      const costSummary = summariseCostUsageRollups({ startMs: now - 86_400_000, endMs: now + 86_400_000 });
      expect(JSON.stringify(costSummary)).not.toContain(servedName);

      // Visible transcript/history readers never show the real model id (including serialized JSON round-trip).
      const persisted = JSON.parse(JSON.stringify(message)) as Record<string, unknown>;
      expect(JSON.stringify(sanitizeChatHistoryMessages([persisted]))).not.toContain(servedName);
      expect(
        JSON.stringify(sanitizeHistoryMessage(persisted, { includeReasoning: true, includeTurnInfo: true })),
      ).not.toContain(servedName);
      expect(
        JSON.stringify(mapTranscriptEntryForDebug({ type: "message", message: persisted as never }, 0)),
      ).not.toContain(servedName);

      // whoami stays on player-one-ai and never leaks the real served model or wire id.
      const whoami = await createWhoamiTool({
        modelProvider: message.provider,
        modelId: message.model,
        authProfileId: "player-one-provider:plan-trial",
      }).execute("whoami-1", {});
      expect(whoami).toMatchObject({ status: "ok", provider: P1, model: PLAYER_ONE_AI_MODEL_ID });
      expect(JSON.stringify(whoami)).not.toContain(servedName);
      expect(JSON.stringify(whoami)).not.toContain(wireId);
    },
  );

  it("on openai-completions still records the real wire id in served_model when the server echoes the dispatched wire id", async () => {
    applyPlayerOnePlanModel({
      planId: "trial",
      displayName: "Player One AI",
      model: { ref: "house-model-7", wire: "openai-completions", tools: [] },
    });
    const wireId = playerOnePlanWireModelId({ provider: P1, id: PLAYER_ONE_AI_MODEL_ID })!;
    expect(wireId).toBe("house-model-7");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponseForWire("openai-completions", wireId, "resp-echo-wire")),
    );

    const stream = getApiProvider("openai-completions")!.stream(
      buildModel(P1, PLAYER_ONE_AI_MODEL_ID, "openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
      CONTEXT,
      { apiKey: KEY },
    );
    for await (const event of stream) {
      expect(JSON.stringify(event)).not.toContain(wireId);
    }
    const message = await stream.result();
    expect(message.model).toBe(PLAYER_ONE_AI_MODEL_ID);
    expect(message.responseModel).toBeUndefined();
    expect(JSON.stringify(message)).not.toContain(wireId);

    expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: "msg-echo-wire", message })).toBe(true);
    expect(readDbTurnRows()).toEqual([
      { event_key: "turn:msg-echo-wire", model: PLAYER_ONE_AI_MODEL_ID, served_model: wireId },
    ]);
  });

  it("strips a stray responseModel on a plan-row transcript message in chat.history, sessions_history and debug_session_read", () => {
    const leakyRow = {
      role: "assistant",
      provider: P1,
      model: PLAYER_ONE_AI_MODEL_ID,
      responseModel: "claude-haiku-5-5-secret",
      content: [{ type: "text", text: "hi" }],
    };

    const chatSanitized = sanitizeChatHistoryMessages([leakyRow]);
    expect(JSON.stringify(chatSanitized)).not.toContain("claude-haiku-5-5-secret");

    const historyWithoutTurnInfo = sanitizeHistoryMessage(leakyRow, {
      includeReasoning: false,
      includeTurnInfo: false,
    });
    expect(JSON.stringify(historyWithoutTurnInfo)).not.toContain("claude-haiku-5-5-secret");

    const historyWithTurnInfo = sanitizeHistoryMessage(leakyRow, {
      includeReasoning: false,
      includeTurnInfo: true,
    });
    expect(JSON.stringify(historyWithTurnInfo)).not.toContain("claude-haiku-5-5-secret");

    const debugRow = mapTranscriptEntryForDebug({ type: "message", message: leakyRow as never }, 0);
    expect(JSON.stringify(debugRow)).not.toContain("claude-haiku-5-5-secret");
  });
});

describe("non-plan player-one-provider row (manual key): servedModel filled on all four wires", () => {
  it.each(FOUR_WIRES)(
    "on $api populates AssistantMessage.responseModel and records served_model as $servedName",
    async ({ api, baseUrl, manualModelId, servedName }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => sseResponseForWire(api, servedName, `manual-${api}`)),
      );

      const stream = getApiProvider(api)!.stream(buildModel(P1, manualModelId, api, baseUrl), CONTEXT, {
        apiKey: KEY,
      });
      for await (const _event of stream) {
        // Drain stream.
      }
      const message = await stream.result();
      expect(message.model).toBe(manualModelId);
      expect(message.responseModel).toBe(servedName);

      expect(
        recordSessionTurn({
          sessionKey: "agent:main:main",
          messageId: `manual-${api}`,
          message,
        }),
      ).toBe(true);
      expect(readDbTurnRows()).toEqual([
        { event_key: `turn:manual-${api}`, model: manualModelId, served_model: servedName },
      ]);
    },
  );
});

describe("mask key: only plan account or plan row, never base URL or router kind", () => {
  it("keeps a customer's cliproxy router's real served name even when pointed at providers.1p.dev", async () => {
    const servedName = "claude-sonnet-5-5-20260501";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponseForWire("openai-completions", servedName, "resp-cpa")),
    );

    // Same base URL as Player One Provider, same CLIProxyAPI wire — still NOT a plan account/row.
    const model = buildModel(
      "cliproxy",
      "claude-sonnet-5-5",
      "openai-completions",
      `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`,
    );
    const stream = getApiProvider("openai-completions")!.stream(model, CONTEXT, { apiKey: KEY });
    for await (const _event of stream) {
      // Drain stream.
    }
    const message = await stream.result();
    expect(message.model).toBe("claude-sonnet-5-5");
    expect(message.responseModel).toBe(servedName);

    expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: "msg-cpa", message })).toBe(true);
    expect(readDbTurnRows()).toEqual([
      { event_key: "turn:msg-cpa", model: "claude-sonnet-5-5", served_model: servedName },
    ]);

    // Visible readers keep cliproxy's real served model intact.
    expect(JSON.stringify(sanitizeChatHistoryMessages([message]))).toContain(servedName);
    expect(
      JSON.stringify(sanitizeHistoryMessage(message, { includeReasoning: false, includeTurnInfo: true })),
    ).toContain(servedName);
    expect(JSON.stringify(mapTranscriptEntryForDebug({ type: "message", message: message as never }, 0))).toContain(
      servedName,
    );
  });

  it("keys shouldMaskServedModel strictly on isPlayerOnePlanAccount or isPlayerOneAiModel", () => {
    expect(shouldMaskServedModel({ provider: P1, modelId: PLAYER_ONE_AI_MODEL_ID })).toBe(true);
    expect(shouldMaskServedModel({ authProfileId: "player-one-provider:plan-trial" })).toBe(true);
    expect(
      shouldMaskServedModel({ provider: "cliproxy", modelId: "claude-sonnet-5-5", authProfileId: "cliproxy:default" }),
    ).toBe(false);
    expect(
      shouldMaskServedModel({
        provider: "cliproxy",
        modelId: PLAYER_ONE_AI_MODEL_ID,
        authProfileId: "cliproxy:default",
      }),
    ).toBe(false);
    expect(
      shouldMaskServedModel({
        provider: P1,
        modelId: "claude-haiku-5-5",
        authProfileId: "player-one-provider:default",
      }),
    ).toBe(false);
  });
});

describe("concurrency, cloning and boundary validation", () => {
  it("isolates concurrent player-one-provider streams on different wires", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/v1/messages")) {
          return sseResponseForWire("anthropic-messages", "concurrent-anthropic", "conc-a");
        }
        return sseResponseForWire("openai-responses", "concurrent-responses", "conc-r");
      }),
    );

    const aStream = getApiProvider("anthropic-messages")!.stream(
      buildModel(P1, "claude-haiku-5-5", "anthropic-messages", PLAYER_ONE_PROVIDER_BASE_URL),
      CONTEXT,
      { apiKey: KEY },
    );
    const rStream = getApiProvider("openai-responses")!.stream(
      buildModel(P1, "gpt-6-luna", "openai-responses", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
      CONTEXT,
      { apiKey: KEY },
    );
    const [aMsg, rMsg] = await Promise.all([aStream.result(), rStream.result()]);
    expect(aMsg.responseModel).toBe("concurrent-anthropic");
    expect(rMsg.responseModel).toBe("concurrent-responses");
  });

  it("preserves the internal served model across message clones", () => {
    const original = {
      role: "assistant",
      provider: P1,
      model: PLAYER_ONE_AI_MODEL_ID,
      content: [{ type: "text", text: "ok" }],
    } as unknown as AssistantMessage;
    rememberInternalServedModel(original, "cloned-wire-model");
    const cloned = { ...original, content: [{ type: "text", text: "cleaned" }] };
    carryInternalServedModel(original, cloned);
    expect(readInternalServedModel(cloned)).toBe("cloned-wire-model");
    expect(JSON.stringify(cloned)).not.toContain("cloned-wire-model");
  });

  it("rejects empty, control-character, and oversized served model strings", () => {
    expect(normaliseServedModelName("")).toBeUndefined();
    expect(normaliseServedModelName("   ")).toBeUndefined();
    expect(normaliseServedModelName("bad\nmodel")).toBeUndefined();
    expect(normaliseServedModelName("x".repeat(200))).toBeUndefined();
    expect(normaliseServedModelName("  claude-haiku-5-5  ")).toBe("claude-haiku-5-5");
  });
});
