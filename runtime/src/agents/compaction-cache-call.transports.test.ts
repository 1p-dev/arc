import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { Type } from "@sinclair/typebox";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveCompactionCacheCallTransport } from "./compaction-cache-call-transport.js";
import { runCompactionCacheCall } from "./compaction-cache-call.js";
import { PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER } from "./compaction-prompt.js";
import { ensureCustomApiRegistered, getCustomApiRegistrySourceId } from "./custom-api-registry.js";
import { createConfiguredOllamaStreamFn } from "./ollama-stream.js";
import { streamSimple, unregisterApiProviders } from "./pi-api-registry.js";
import { applyExtraParamsToAgent } from "./pi-embedded-runner/extra-params.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./pi-embedded-runner/run/attempt.js";
import { installRuntimeApiKeyResolver } from "./pi-model-discovery.js";
import {
  TEST_HARNESS_API_LABELS,
  TEST_HARNESS_APIS,
  TEST_HARNESS_MODELS,
  TEST_HARNESS_PROVIDER_ID,
  testHarnessBaseUrl,
  type TestHarnessApi,
} from "./test-harness/catalog.js";
import { parseTestHarnessScenario, type TestHarnessCapture } from "./test-harness/scenario.js";
import { createTestHarnessServer, type TestHarnessServerHandle } from "./test-harness/server.js";
import { createTestHarnessContextWrapper } from "./test-harness/stream-wrapper.js";
import { createTestModelRuntime } from "./test-helpers/pi-test-model-runtime.js";
import { resolveTranscriptPolicy } from "./transcript-policy.js";

/**
 * The compaction call on every model API a chat turn can reach, and on an API
 * no adapter knows (private-repo/1p/plans/session-compaction-strategies/sections/01-every-provider.md).
 *
 * A real pi session talks to the development provider over each wire, through
 * the adapter that API's rows use in production and the attempt's own payload
 * wrappers, for two turns. Then the compaction call runs. The provider
 * captures both requests as they arrived, and the call's must be the turn's
 * with one more message: the same endpoint and fields, the same messages in
 * the same form, and the instruction last as a message of its own. That is
 * what lets the provider read the conversation from its cache. The provider
 * recognizes the call on each wire and answers it with a summary, so each
 * transport also makes a compaction by the new call.
 */

const SESSION_KEY = "agent:main:cache-call-transports";
const RUN_ID = "run-cache-call-transports";
const LOOKUP_RESULT = "the lookup found one record";

/** Where each wire carries its messages. */
const MESSAGES_FIELD: Record<TestHarnessApi, string> = {
  "anthropic-messages": "messages",
  "bedrock-converse-stream": "messages",
  "openai-responses": "input",
  "openai-codex-responses": "input",
  "openai-completions": "messages",
  "google-generative-ai": "contents",
  ollama: "messages",
  "azure-openai-responses": "input",
  "google-vertex": "contents",
  "mistral-conversations": "messages",
};

/**
 * An API no adapter of pi-ai's or the runtime's knows, registered as a custom
 * API is: its stream is handed the turn's context and sends it on the chat
 * completions wire.
 */
const CUSTOM_API = "player-one-test-custom-api";

/**
 * The transports the call is sent on: the model's API, the wire the
 * development provider answers it on, and the harness row label it uses.
 */
type Transport = { api: string; wire: TestHarnessApi; label: string };
const TRANSPORTS: Transport[] = [
  ...TEST_HARNESS_APIS.map((api) => ({ api, wire: api, label: TEST_HARNESS_API_LABELS[api] })),
  { api: CUSTOM_API, wire: "openai-completions", label: TEST_HARNESS_API_LABELS["openai-completions"] },
];

const handles: TestHarnessServerHandle[] = [];

beforeAll(() => {
  ensureCustomApiRegistered(CUSTOM_API, (model, context, options) =>
    streamSimple({ ...model, api: "openai-completions" }, context, options),
  );
});

afterAll(() => {
  unregisterApiProviders(getCustomApiRegistrySourceId(CUSTOM_API));
});

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await new Promise<void>((resolve) => handle.server.close(() => resolve()));
  }
});

async function startHarness(): Promise<{ handle: TestHarnessServerHandle; port: number }> {
  const handle = createTestHarnessServer();
  handles.push(handle);
  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", () => resolve()));
  const address = handle.server.address();
  if (!address || typeof address === "string") {
    throw new Error("the harness has no address");
  }
  return { handle, port: address.port };
}

function harnessModel(transport: Transport, port: number): Model<Api> {
  const row = TEST_HARNESS_MODELS.find((entry) => entry.id === `${transport.label}-64k`);
  if (!row) {
    throw new Error(`no harness row ${transport.label}-64k`);
  }
  return {
    id: row.id,
    name: row.name,
    api: transport.api,
    provider: TEST_HARNESS_PROVIDER_ID,
    baseUrl: testHarnessBaseUrl(transport.wire, port),
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: row.contextWindow,
    maxTokens: row.maxTokens, // secret-scan-ok: model output limit
  } as Model<Api>;
}

/** The attempt's stack for this model, in its order: transport, provider wrappers, harness context, sanitiser. */
function attemptStreamFunction(model: Model<Api>): StreamFn {
  const holder: { streamFn?: StreamFn } = {
    streamFn: model.api === "ollama" ? createConfiguredOllamaStreamFn({ model }) : (streamSimple as StreamFn),
  };
  applyExtraParamsToAgent(holder, undefined, model.provider, model.id);
  const withContext = createTestHarnessContextWrapper(holder.streamFn, { sessionKey: SESSION_KEY, runId: RUN_ID });
  return wrapStreamFnSanitizeMalformedToolCalls(
    withContext,
    new Set(["lookup"]),
    resolveTranscriptPolicy({ modelApi: model.api, provider: model.provider, modelId: model.id }),
  );
}

const lookupTool = {
  name: "lookup",
  label: "lookup",
  description: "Look a record up.",
  parameters: Type.Object({ query: Type.String() }),
  execute: async () => ({ content: [{ type: "text" as const, text: LOOKUP_RESULT }], details: {} }),
} satisfies ToolDefinition;

async function createSession(model: Model<Api>) {
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  const { runtime, credentials } = await createTestModelRuntime(model);
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: runtime,
    model,
    noTools: "builtin",
    customTools: [lookupTool],
    resourceLoader,
    sessionManager: SessionManager.inMemory("cache-call-transports"),
    settingsManager,
  });
  // As the attempt wires it: the agent reads the provider's key from the credential store.
  installRuntimeApiKeyResolver(session.agent, credentials);
  session.agent.streamFunction = attemptStreamFunction(model);
  return session;
}

function wireMessages(wire: TestHarnessApi, capture: TestHarnessCapture): unknown[] {
  const messages = (capture.body as Record<string, unknown>)[MESSAGES_FIELD[wire]];
  return Array.isArray(messages) ? messages : [];
}

function withoutMessages(wire: TestHarnessApi, capture: TestHarnessCapture): Record<string, unknown> {
  const { [MESSAGES_FIELD[wire]]: _messages, ...rest } = capture.body as Record<string, unknown>;
  return rest;
}

/**
 * Two turns, the second ending as `ending` says, then the compaction call. The
 * call cuts just before the second turn's last reply, so it repeats the request
 * that reply answered, which ended on the person's message or on a tool result.
 */
async function turnThenCompaction(transport: Transport, ending: "message" | "tool result") {
  const { handle, port } = await startHarness();
  const model = harnessModel(transport, port);
  const steps =
    ending === "message"
      ? [
          { type: "tool_call", name: "lookup", arguments: { query: "first" } },
          { type: "text", text: "first answer" },
          { type: "text", text: "second answer" },
        ]
      : [
          { type: "text", text: "first answer" },
          { type: "tool_call", name: "lookup", arguments: { query: "second" } },
          { type: "text", text: "second answer" },
        ];
  // The turns use these up; the compaction call then gets the harness's own answer to it, a summary.
  handle.state.setScenario(SESSION_KEY, parseTestHarnessScenario({ steps }));
  const session = await createSession(model);
  await session.prompt("first question");
  await session.prompt("second question");
  // A turn the provider refused shows here with its reason, before the captures are read.
  const last = session.agent.state.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string };
  expect(last.errorMessage).toBeUndefined();
  expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });

  const result = await runCompactionCacheCall({
    agent: session.agent,
    contextWindowTokens: model.contextWindow, // secret-scan-ok -- token count
    instruction: `${PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER}\n\nSummarize the conversation.`,
    estimatedInstructionTokens: 200, // secret-scan-ok -- token count
    replyRoomTokens: 20_000, // secret-scan-ok -- token count
    cacheLifetime: "unknown",
    wholeRequestOptions: resolveCompactionCacheCallTransport({ api: transport.api }).wholeRequestOptions,
    signal: new AbortController().signal,
  });
  const captures = handle.state.getCaptures(SESSION_KEY);
  return { result, turn: captures.at(-2), call: captures.at(-1), captures };
}

const transportOf = (api: string): Transport => {
  const transport = TRANSPORTS.find((entry) => entry.api === api);
  if (!transport) {
    throw new Error(`no transport ${api}`);
  }
  return transport;
};

describe("the compaction call on every transport", () => {
  for (const ending of ["message", "tool result"] as const) {
    it.each(TRANSPORTS)(`on $api, after a ${ending}, is the turn's request plus the instruction`, async (transport) => {
      const { result, turn, call, captures } = await turnThenCompaction(transport, ending);

      expect(captures).toHaveLength(4);
      expect(turn?.compactionRequest).toBe(false);
      // The development provider recognized the call on this wire and answered it with a summary.
      expect(call?.compactionRequest).toBe(true);
      expect(result).toMatchObject({ ok: true, attempts: 1 });
      expect(result.ok && result.summary).toContain("## Goal");
      if (!turn || !call) {
        throw new Error("missing captures");
      }

      // The same endpoint, the same model, and every field but the messages the same.
      expect(call.path).toBe(turn.path);
      expect(withoutMessages(transport.wire, call)).toEqual(withoutMessages(transport.wire, turn));
      // The turn's messages unchanged, then the instruction as a message of its own.
      const turnMessages = wireMessages(transport.wire, turn);
      const callMessages = wireMessages(transport.wire, call);
      expect(callMessages).toHaveLength(turnMessages.length + 1);
      expect(callMessages.slice(0, -1)).toEqual(turnMessages);
      expect(JSON.stringify(callMessages.at(-1))).toContain(PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER);
      expect(JSON.stringify(turnMessages.at(-1))).toContain(ending === "message" ? "second question" : LOOKUP_RESULT);
    });
  }

  // Google's adapter joins neither a user message to the one before it nor a
  // tool result to a later message, and nor does the turn's sanitizer, so the
  // instruction is a second user turn in a row. A turn already sends that
  // shape whenever a model-only message follows the person's own (the
  // trailing context), so the call adds no shape a turn does not send. Vertex
  // converts the messages with the same code.
  it.each(["google-generative-ai", "google-vertex"] as const)(
    "on %s, the instruction is a user turn of its own after the turn's last user turn",
    async (api) => {
      for (const ending of ["message", "tool result"] as const) {
        const { turn, call } = await turnThenCompaction(transportOf(api), ending);
        if (!turn || !call) {
          throw new Error("missing captures");
        }
        const contents = wireMessages(api, call) as Array<{ role: string; parts: unknown[] }>;
        expect(contents.slice(-2).map((content) => content.role)).toEqual(["user", "user"]);
        expect(contents.at(-2)).toEqual(wireMessages(api, turn).at(-1));
        expect(contents.at(-1)?.parts).toHaveLength(1);
      }
    },
  );
});
