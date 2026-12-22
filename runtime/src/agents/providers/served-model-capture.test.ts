// Player One AI (A-1201-11, A4): servedModel captured on all four wires for
// both plan providers, kept out of every visible surface for trial plan accounts and the plan row,
// and kept verbatim for a customer's own cliproxy router and manual keys.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Api, AssistantMessage, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_PROVIDER_BASE_URL } from "../../../extensions/player-one-provider/index.js";
import {
  finishDatabaseCopy,
  redactDatabaseCopy,
  stripUsageServedModelFromSnapshot,
} from "../../backup/instance-databases.js";
import {
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../../canon/player-one-plans.js";
import { sanitizeChatHistoryMessages } from "../../gateway/chat-history-policy.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "../../gateway/usage-db/database.js";
import { recordSessionTurn } from "../../gateway/usage-db/session-turns.js";
import { listUsageEvents, listUsageRollups, summariseCostUsageRollups } from "../../gateway/usage-db/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createSqliteSnapshot } from "../../player-one-db/sqlite-snapshot.js";
import { mapTranscriptEntryForDebug } from "../../sessions/transcript-read.js";
import { getApiProvider, getBuiltInApiProvider, registerBuiltInApiProviders } from "../pi-api-registry.js";
import { wrapStreamFnFirstContentTimeout } from "../pi-embedded-runner/provider-first-content-timeout.js";
import { sanitizeHistoryMessage } from "../tools/sessions-history-format.js";

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: true,
    sources: ["profile:player-one-trial:plan-trial"],
    providers: [
      {
        id: "player-one-trial:plan-trial",
        provider: "player-one-trial",
        type: "api_key",
        source: "profile",
        customName: "Player One · Trial",
        billing: "included",
      },
    ],
    accountOrder: {},
    lastGood: { "player-one-trial": "player-one-trial:plan-trial" },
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
  ARC_STREAM_AUTH_PROFILE_ID,
  carryInternalServedModel,
  normaliseServedModelName,
  readInternalServedAccount,
  readInternalServedModel,
  rememberInternalServedAccount,
  rememberInternalServedModel,
  shouldMaskServedModel,
  withStreamAuthProfileId,
  wrapPlayerOneServedModel,
} from "./served-model-capture.js";

/** Player One Trial: the plan row `player-one-trial/player-one-ai` and its plan account. */
const TRIAL = PLAYER_ONE_TRIAL_PROVIDER_ID;
/** Player One Provider: an operator's own key and its real-named rows. */
const PROV = PLAYER_ONE_PROVIDER_ID;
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
      const wireId = playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })!;
      expect(wireId).not.toBe(PLAYER_ONE_AI_MODEL_ID);

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => sseResponseForWire(api, servedName, `resp-${api}`)),
      );

      const stream = getApiProvider(api)!.stream(buildModel(TRIAL, PLAYER_ONE_AI_MODEL_ID, api, baseUrl), CONTEXT, {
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
        authProfileId: "player-one-trial:plan-trial",
      }).execute("whoami-1", {});
      expect(whoami).toMatchObject({ status: "ok", provider: TRIAL, model: PLAYER_ONE_AI_MODEL_ID });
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
    const wireId = playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })!;
    expect(wireId).toBe("house-model-7");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponseForWire("openai-completions", wireId, "resp-echo-wire")),
    );

    const stream = getApiProvider("openai-completions")!.stream(
      buildModel(TRIAL, PLAYER_ONE_AI_MODEL_ID, "openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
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
      provider: TRIAL,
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

      const stream = getApiProvider(api)!.stream(buildModel(PROV, manualModelId, api, baseUrl), CONTEXT, {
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

  it("keys shouldMaskServedModel strictly on isPlayerOneTrialAccount or isPlayerOneAiModel", () => {
    expect(shouldMaskServedModel({ provider: TRIAL, modelId: PLAYER_ONE_AI_MODEL_ID })).toBe(true);
    expect(shouldMaskServedModel({ authProfileId: "player-one-trial:plan-trial" })).toBe(true);
    // A paid plan's account shows its router's models under their real names: not masked.
    expect(
      shouldMaskServedModel({
        provider: PROV,
        modelId: "claude-haiku-5-5",
        authProfileId: "player-one-provider:plan-paid",
      }),
    ).toBe(false);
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
        provider: PROV,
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
      buildModel(PROV, "claude-haiku-5-5", "anthropic-messages", PLAYER_ONE_PROVIDER_BASE_URL),
      CONTEXT,
      { apiKey: KEY },
    );
    const rStream = getApiProvider("openai-responses")!.stream(
      buildModel(PROV, "gpt-6-luna", "openai-responses", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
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
      provider: TRIAL,
      model: PLAYER_ONE_AI_MODEL_ID,
      content: [{ type: "text", text: "ok" }],
    } as unknown as AssistantMessage;
    rememberInternalServedModel(original, "cloned-wire-model");
    const cloned = { ...original, content: [{ type: "text", text: "cleaned" }] };
    carryInternalServedModel(original, cloned);
    expect(readInternalServedModel(cloned)).toBe("cloned-wire-model");
    expect(JSON.stringify(cloned)).not.toContain("cloned-wire-model");
  });

  it("keeps the served account off the message and carries it across clones and by response id", () => {
    const original = {
      role: "assistant",
      provider: "xai",
      model: "grok-5",
      responseId: "resp-account-1",
      content: [{ type: "text", text: "ok" }],
    } as unknown as AssistantMessage;
    const keysBefore = Object.keys(original);
    rememberInternalServedAccount(original, "xai:operator@example.com");
    expect(Object.keys(original)).toEqual(keysBefore);
    expect(Object.getOwnPropertySymbols(original)).toEqual([]);
    expect(JSON.stringify(original)).not.toContain("example.com");
    const cloned = { ...original, content: [{ type: "text", text: "cleaned" }] };
    carryInternalServedModel(original, cloned);
    expect(readInternalServedAccount(cloned)).toBe("xai:operator@example.com");
    expect(JSON.stringify(cloned)).not.toContain("example.com");
    // A copy that was not carried still matches by its response id.
    expect(readInternalServedAccount(structuredClone(original))).toBe("xai:operator@example.com");
    rememberInternalServedAccount({ role: "assistant" }, "  ");
    expect(readInternalServedAccount({ role: "assistant" })).toBeUndefined();
  });

  it("rejects empty, control-character, and oversized served model strings", () => {
    expect(normaliseServedModelName("")).toBeUndefined();
    expect(normaliseServedModelName("   ")).toBeUndefined();
    expect(normaliseServedModelName("bad\nmodel")).toBeUndefined();
    expect(normaliseServedModelName("x".repeat(200))).toBeUndefined();
    expect(normaliseServedModelName("  claude-haiku-5-5  ")).toBe("claude-haiku-5-5");
  });
});

describe("review-788 regressions: fetch tap, plan authProfileId, error scrubbing, promise stream, peek timeout, backups", () => {
  it("P1-1: a fetch reference captured while a Player One call is open keeps working after release", async () => {
    applyPlayerOnePlanModel({
      planId: "trial",
      displayName: "Player One AI",
      model: { ref: "house-model-7", wire: "openai-completions", tools: [] },
    });

    const baseFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("after-release")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return sseResponseForWire("openai-completions", "house-model-7-served", "resp-p1-1");
    });
    vi.stubGlobal("fetch", baseFetch);

    const stream = getApiProvider("openai-completions")!.stream(
      buildModel(TRIAL, PLAYER_ONE_AI_MODEL_ID, "openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
      CONTEXT,
      { apiKey: KEY },
    );
    // Simulate SDKs / gaxios / OAuth adapters storing globalThis.fetch mid-call.
    const capturedFetch = globalThis.fetch;
    for await (const _event of stream) {
      // Drain stream.
    }
    const message = await stream.result();
    expect(readInternalServedModel(message)).toBe("house-model-7-served");
    expect("responseModel" in message).toBe(false);

    // After the plan call has completely settled, the captured reference must never throw.
    const afterRes = await capturedFetch("https://example.invalid/after-release");
    expect(afterRes.ok).toBe(true);
    expect(await afterRes.json()).toEqual({ ok: true });
    expect(baseFetch).toHaveBeenCalledTimes(2);
  });

  it("P2-1: masks a plan-* authProfileId on a non-player-one-ai row via both getApiProvider and getBuiltInApiProvider", async () => {
    const servedName = "claude-haiku-5-5-plan-secret";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponseForWire("openai-completions", servedName, "resp-p2-1")),
    );

    const model = buildModel(PROV, "claude-haiku-5-5", "openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`);
    const planOptions = withStreamAuthProfileId({ apiKey: KEY }, "player-one-trial:plan-trial");
    expect(Object.keys(planOptions)).not.toContain(String(ARC_STREAM_AUTH_PROFILE_ID));

    for (const [label, provider] of [
      ["registry", getApiProvider("openai-completions")!],
      ["builtin", getBuiltInApiProvider("openai-completions")!],
    ] as const) {
      const stream = provider.stream(model, CONTEXT, planOptions);
      for await (const event of stream) {
        expect(JSON.stringify(event)).not.toContain(servedName);
      }
      const message = await stream.result();
      expect(message.responseModel).toBeUndefined();
      expect("responseModel" in message).toBe(false);
      expect(JSON.stringify(message)).not.toContain(servedName);
      expect(readInternalServedModel(message)).toBe(servedName);
      expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: `p2-1-${label}`, message })).toBe(true);
    }

    // Contrast: the same non-player-one-ai row under a manual profile keeps its real served model.
    const manualStream = getBuiltInApiProvider("openai-completions")!.stream(
      model,
      CONTEXT,
      withStreamAuthProfileId({ apiKey: KEY }, "player-one-provider:default"),
    );
    for await (const _event of manualStream) {
      // Drain stream.
    }
    const manualMessage = await manualStream.result();
    expect(manualMessage.responseModel).toBe(servedName);
  });

  it("P2-2: scrubs wire id and plan ref from provider 429/404 errorMessage on plan calls and first-content timeout", async () => {
    applyPlayerOnePlanModel({
      planId: "trial",
      displayName: "Player One AI",
      model: { ref: "google/gemini-4-neon", wire: "openai-completions", tools: [] },
    });
    const wireId = playerOnePlanWireModelId({ provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID })!;
    expect(wireId).toBe("gemini-4-neon");

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                message: `429 Quota exceeded for google/gemini-4-neon (model: ${wireId})`,
                type: "rate_limit_error",
              },
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    const stream = getApiProvider("openai-completions")!.stream(
      buildModel(TRIAL, PLAYER_ONE_AI_MODEL_ID, "openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
      CONTEXT,
      withStreamAuthProfileId({ apiKey: KEY }, "player-one-trial:plan-trial"),
    );
    for await (const event of stream) {
      expect(JSON.stringify(event)).not.toContain(wireId);
      expect(JSON.stringify(event)).not.toContain("google/gemini-4-neon");
    }
    const message = await stream.result();
    expect(message.stopReason).toBe("error");
    expect(message.model).toBe(PLAYER_ONE_AI_MODEL_ID);
    expect(message.errorMessage).toContain("Player One AI");
    expect(message.errorMessage).not.toContain(wireId);
    expect(message.errorMessage).not.toContain("google/gemini-4-neon");

    // First-content timeout error builder also scrubs wire ids thrown from upstream.
    const timeoutWrapped = wrapStreamFnFirstContentTimeout(
      () => {
        throw new Error(`404 Not Found: model ${wireId} (google/gemini-4-neon) refused`);
      },
      { timeoutMs: 5_000, authProfileId: "player-one-trial:plan-trial" },
    );
    const timeoutStream = await timeoutWrapped(
      buildModel(TRIAL, PLAYER_ONE_AI_MODEL_ID, "openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
      CONTEXT,
      { apiKey: KEY },
    );
    const timeoutMsg = await timeoutStream.result();
    expect(timeoutMsg.stopReason).toBe("error");
    expect(timeoutMsg.errorMessage).toContain("Player One AI");
    expect(timeoutMsg.errorMessage).not.toContain(wireId);
    expect(timeoutMsg.errorMessage).not.toContain("google/gemini-4-neon");

    // Contrast: non-plan cliproxy errors keep their real model id untouched.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: "404 model claude-sonnet-5-5 not found" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const cpaStream = getApiProvider("openai-completions")!.stream(
      buildModel("cliproxy", "claude-sonnet-5-5", "openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
      CONTEXT,
      { apiKey: KEY },
    );
    const cpaMsg = await cpaStream.result();
    expect(cpaMsg.stopReason).toBe("error");
    expect(cpaMsg.errorMessage).toContain("claude-sonnet-5-5");
  });

  it("P3-1: masks and releases a stream function that returns a Promise", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponseForWire("openai-completions", "real-promise-model", "resp-p3-1")),
    );

    const makeFakeStream = () => {
      let resolve!: (msg: AssistantMessage) => void;
      const done = new Promise<AssistantMessage>((r) => {
        resolve = r;
      });
      const msg = {
        role: "assistant",
        provider: TRIAL,
        model: PLAYER_ONE_AI_MODEL_ID,
        content: [],
      } as unknown as AssistantMessage & { responseModel?: string };
      void (async () => {
        const res = await fetch("https://providers.1p.dev/v1/chat/completions");
        await res.text();
        msg.responseModel = "real-promise-model";
        resolve(msg);
      })();
      return {
        result: () => done,
        [Symbol.asyncIterator]: async function* () {
          const final = await done;
          yield { type: "done", message: final };
        },
      };
    };

    const pending = wrapPlayerOneServedModel(
      { provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID, api: "openai-completions" },
      () => Promise.resolve(makeFakeStream()) as never,
    ) as unknown as Promise<ReturnType<typeof makeFakeStream>>;
    const stream = await pending;
    const msg = await stream.result();
    expect(JSON.stringify(msg)).not.toContain("real-promise-model");
    expect("responseModel" in msg).toBe(false);
    expect(readInternalServedModel(msg)).toBe("real-promise-model");

    // Rejected promise stream rejects cleanly without throwing on release.
    await expect(
      wrapPlayerOneServedModel(
        { provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID, api: "openai-completions" },
        () => Promise.reject(new Error("boom")) as never,
      ) as unknown as Promise<unknown>,
    ).rejects.toThrow("boom");
  });

  it("P3-2: bounds waiting for a stalled peek branch on stream completion", async () => {
    let peekCancelled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const stalled = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"ping"}\n\n'));
          },
          cancel() {
            peekCancelled = true;
          },
        });
        return new Response(stalled, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }),
    );

    let resolve!: (msg: AssistantMessage) => void;
    const done = new Promise<AssistantMessage>((r) => {
      resolve = r;
    });
    const fakeStream = {
      result: () => done,
      [Symbol.asyncIterator]: async function* () {
        yield { type: "done", message: await done };
      },
    };

    const startedAt = Date.now();
    const wrapped = wrapPlayerOneServedModel(
      { provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID, api: "openai-completions" },
      () => {
        void (async () => {
          const res = await fetch("https://providers.1p.dev/v1/chat/completions");
          // Caller cancels its own branch without the upstream closing.
          await res.body?.cancel();
          resolve({
            role: "assistant",
            provider: TRIAL,
            model: PLAYER_ONE_AI_MODEL_ID,
            content: [],
          } as unknown as AssistantMessage);
        })();
        return fakeStream as unknown as AssistantMessageEventStream;
      },
      { peekSettleTimeoutMs: 40 },
    );

    const msg = await wrapped.result();
    const elapsedMs = Date.now() - startedAt;
    expect(msg.model).toBe(PLAYER_ONE_AI_MODEL_ID);
    expect(elapsedMs).toBeLessThan(500);
    // Release aborts the timed-out peek reader so the upstream tee branch is cancelled.
    await new Promise((r) => setTimeout(r, 20));
    expect(peekCancelled).toBe(true);
  });

  it("P3-3: leaves responseModel out of sessions_history turn info for plan accounts and plan rows", () => {
    const planProfileRow = {
      role: "assistant",
      provider: PROV,
      model: "claude-haiku-5-5",
      authProfileId: "player-one-trial:plan-trial",
      responseModel: "claude-haiku-5-5-secret",
      content: [{ type: "text", text: "hi" }],
    };
    const withTurnInfo = sanitizeHistoryMessage(planProfileRow, {
      includeReasoning: false,
      includeTurnInfo: true,
    });
    expect(JSON.stringify(withTurnInfo)).not.toContain("claude-haiku-5-5-secret");

    const nonPlanRow = {
      role: "assistant",
      provider: "cliproxy",
      model: "claude-sonnet-5-5",
      responseModel: "claude-sonnet-5-5-20260501",
      content: [{ type: "text", text: "hi" }],
    };
    const withoutTurnInfo = sanitizeHistoryMessage(nonPlanRow, {
      includeReasoning: false,
      includeTurnInfo: false,
    });
    expect(JSON.stringify(withoutTurnInfo)).not.toContain("claude-sonnet-5-5-20260501");
  });

  it("P3-4: clears usage_events.served_model in usage.db backup snapshots (secrets-on and secrets-off)", async () => {
    const secretServed = "claude-haiku-5-5-backup-secret";
    const msg = {
      role: "assistant",
      provider: TRIAL,
      model: PLAYER_ONE_AI_MODEL_ID,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
      content: [{ type: "text", text: "ok" }],
    } as unknown as AssistantMessage;
    rememberInternalServedModel(msg, secretServed);
    expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: "backup-turn-1", message: msg })).toBe(true);
    expect(readDbTurnRows()).toEqual([
      { event_key: "turn:backup-turn-1", model: PLAYER_ONE_AI_MODEL_ID, served_model: secretServed },
    ]);

    const liveUsageDbPath = join(usageDir, "usage.db");
    for (const includeSecrets of [true, false]) {
      const copyPath = join(usageDir, `snapshot-${includeSecrets ? "secrets" : "redacted"}.db`);
      await createSqliteSnapshot(liveUsageDbPath, copyPath);
      stripUsageServedModelFromSnapshot(copyPath);
      if (includeSecrets) {
        await finishDatabaseCopy(copyPath);
      } else {
        await redactDatabaseCopy(copyPath);
      }

      const copyDb = new DatabaseSync(copyPath, { readOnly: true });
      try {
        const rows = copyDb
          .prepare("SELECT event_key, model, served_model FROM usage_events ORDER BY id")
          .all() as Array<{ event_key: string; model: string; served_model: string | null }>;
        expect(rows).toEqual([{ event_key: "turn:backup-turn-1", model: PLAYER_ONE_AI_MODEL_ID, served_model: null }]);
      } finally {
        copyDb.close();
      }
      // Compacted snapshot must not retain the cleared served_model even in raw SQLite pages.
      expect(readFileSync(copyPath).includes(Buffer.from(secretServed))).toBe(false);
    }

    // Live usage.db keeps its internal served_model intact.
    expect(readDbTurnRows()).toEqual([
      { event_key: "turn:backup-turn-1", model: PLAYER_ONE_AI_MODEL_ID, served_model: secretServed },
    ]);
  });

  it("second-look P3: does not stack wrappers when code saves and restores an earlier wrapped fetch", async () => {
    const base1 = vi.fn(async () => sseResponseForWire("openai-completions", "served-base-1", "resp-wrap-1"));
    const base2 = vi.fn(async () => sseResponseForWire("openai-completions", "served-base-2", "resp-wrap-2"));
    vi.stubGlobal("fetch", base1);

    const runOne = async () => {
      const stream = getApiProvider("openai-completions")!.stream(
        buildModel(TRIAL, PLAYER_ONE_AI_MODEL_ID, "openai-completions", `${PLAYER_ONE_PROVIDER_BASE_URL}/v1`),
        CONTEXT,
        { apiKey: KEY },
      );
      return await stream.result();
    };

    const m1 = await runOne();
    expect(readInternalServedModel(m1)).toBe("served-base-1");
    const savedW1 = globalThis.fetch;

    // Another caller replaces fetch, a plan call wraps base2, then the first wrapper is restored.
    globalThis.fetch = base2 as unknown as typeof fetch;
    const m2 = await runOne();
    expect(readInternalServedModel(m2)).toBe("served-base-2");
    expect(globalThis.fetch).not.toBe(savedW1);

    globalThis.fetch = savedW1;
    const m3 = await runOne();
    expect(readInternalServedModel(m3)).toBe("served-base-1");
    expect(globalThis.fetch).toBe(savedW1);
  });

  it("second-look P3: a retry after a caller branch cancel still captures served_model on the retry", async () => {
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          const stalled = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"type":"ping"}\n\n'));
            },
          });
          return new Response(stalled, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return sseResponseForWire("openai-completions", "real-retry-model", "resp-retry-2");
      }),
    );

    let resolve!: (msg: AssistantMessage) => void;
    const done = new Promise<AssistantMessage>((r) => {
      resolve = r;
    });
    const fakeStream = {
      result: () => done,
      [Symbol.asyncIterator]: async function* () {
        yield { type: "done", message: await done };
      },
    };

    const wrapped = wrapPlayerOneServedModel(
      { provider: TRIAL, id: PLAYER_ONE_AI_MODEL_ID, api: "openai-completions" },
      () => {
        void (async () => {
          // Attempt 1: caller cancels its stalled body branch (triggering that peek's bounded abort).
          const res1 = await fetch("https://providers.1p.dev/v1/chat/completions");
          await res1.body?.cancel();
          // Attempt 2 (retry in the same call): must get a fresh, non-aborted peek controller.
          const res2 = await fetch("https://providers.1p.dev/v1/chat/completions");
          await res2.text();
          resolve({
            role: "assistant",
            provider: TRIAL,
            model: PLAYER_ONE_AI_MODEL_ID,
            content: [],
          } as unknown as AssistantMessage);
        })();
        return fakeStream as unknown as AssistantMessageEventStream;
      },
      { peekSettleTimeoutMs: 40 },
    );

    const msg = await wrapped.result();
    expect(attempt).toBe(2);
    expect("responseModel" in msg).toBe(false);
    expect(readInternalServedModel(msg)).toBe("real-retry-model");
  });
});
