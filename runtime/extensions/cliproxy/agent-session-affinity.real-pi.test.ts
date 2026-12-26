/**
 * The affinity key on a chat turn, from a real pi agent session to the request a router receives.
 *
 * pi's agent session puts an async `onPayload` on every turn, so the router wrapper always meets an async hook there.
 * A test that calls the wrapper alone doesn't show that. Here the session, Arc's request wrappers, the bundled plugin
 * and pi-ai's wire code are the real ones; only the router is a stand-in, and it records what it was sent.
 */
import http from "node:http";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { streamSimple } from "player-one/plugin-sdk/provider-stream";
import { afterEach, describe, expect, it } from "vitest";
import { applyExtraParamsToAgent } from "../../src/agents/pi-embedded-runner/extra-params.js";
import {
  clearAdapterSnapshotsForTests,
  setAdapterSnapshots,
} from "../../src/agents/providers/virtual-account-adapter.js";
import { createTestModelRuntime } from "../../src/agents/test-helpers/pi-test-model-runtime.js";
import { clearProviderRuntimeHookCache } from "../../src/plugins/provider-runtime.js";
import { normalizeCliProxyCredentialsToSnapshots } from "./src/virtual-account-mapping.js";

const ANTHROPIC_SSE = [
  {
    type: "message_start",
    message: {
      id: "m",
      type: "message",
      role: "assistant",
      model: "x",
      content: [],
      usage: { input_tokens: 3, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]
  .map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`)
  .join("");

const COMPLETIONS_SSE = [
  { choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
]
  .map((data) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", ...data })}\n\n`)
  .concat("data: [DONE]\n\n")
  .join("");

type SentBody = { metadata?: { user_id?: unknown }; prompt_cache_key?: unknown };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  clearProviderRuntimeHookCache();
  clearAdapterSnapshotsForTests();
});

async function startRouter() {
  const sent: SentBody[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      sent.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as SentBody);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(req.url?.endsWith("/v1/messages") ? ANTHROPIC_SSE : COMPLETIONS_SSE);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected a TCP address");
  }
  return { root: `http://127.0.0.1:${address.port}`, sent };
}

/** A new chat of `agentId`, its requests wrapped as a run wraps them. */
async function openChat(model: Model<Api>, agentId: string) {
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const sessionManager = SessionManager.inMemory();
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(model)).runtime,
    model,
    tools: [],
    resourceLoader: new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: process.cwd(),
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    }),
    sessionManager,
    settingsManager,
  });
  closers.push(async () => session.dispose());
  const agent: { streamFn?: StreamFn } = {
    streamFn: (streamModel, context, options) =>
      streamSimple(streamModel, context, { ...options, apiKey: "test-router-key" }), // secret-scan-ok: a fake router's stand-in key
  };
  applyExtraParamsToAgent(agent, {}, model.provider, model.id, undefined, "off", agentId);
  if (!agent.streamFn) {
    throw new Error("the run's wrappers left no stream function");
  }
  session.agent.streamFunction = agent.streamFn;
  return { id: sessionManager.getSessionId(), say: (text: string) => session.prompt(text) };
}

function routerModel(root: string, wire: { api: Api; id: string; path: string }): Model<Api> {
  return {
    id: wire.id,
    name: wire.id,
    api: wire.api,
    provider: "cliproxy",
    baseUrl: `${root}${wire.path}`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 1024,
  };
}

describe("a chat turn through a router carries the chat's own affinity key", () => {
  it.each([
    {
      api: "anthropic-messages",
      id: "claude-opus-5-5",
      path: "",
      keyOf: (body: SentBody | undefined) => body?.metadata?.user_id,
    },
    {
      api: "openai-completions",
      id: "gpt-6",
      path: "/v1",
      keyOf: (body: SentBody | undefined) => body?.prompt_cache_key,
    },
  ] as const)("$api: the same on each turn of a chat, another for the agent's next chat", async (wire) => {
    const router = await startRouter();
    const model = routerModel(router.root, wire);

    const first = await openChat(model, "ada");
    const second = await openChat(model, "ada");
    await first.say("hello");
    await second.say("hello");
    await first.say("and again");

    expect(first.id).not.toBe(second.id);
    expect(router.sent.map(wire.keyOf)).toEqual([first.id, second.id, first.id]);
  });

  it.each([
    { name: "Antigravity's own Claude id", api: "anthropic-messages", id: "claude-opus-5-5-high", path: "" },
    { name: "Antigravity's own GPT-OSS id", api: "openai-completions", id: "gpt-oss-120b-medium", path: "/v1" },
    { name: "an id Antigravity shares with another plan", api: "anthropic-messages", id: "claude-opus-5-5", path: "" },
  ] as const)("sends none for $name", async (wire) => {
    if (wire.id === "claude-opus-5-5") {
      // What a sync keeps of the router's own account list.
      const snapshots = normalizeCliProxyCredentialsToSnapshots({
        credentials: {
          files: [
            { auth_index: "idx-a1", type: "claude", account_type: "oauth" },
            { auth_index: "idx-a2", type: "antigravity", account_type: "oauth" },
          ],
        },
        modelsByRef: {
          "idx-a1": { models: [{ id: wire.id }] },
          "idx-a2": { models: [{ id: wire.id }, { id: `${wire.id}-high` }] },
        },
        observedAt: 1,
        label: "CLIProxyAPI",
        operatorScoped: true,
      });
      expect(snapshots.map((account) => account.provider)).toEqual(["anthropic", "google-antigravity"]);
      setAdapterSnapshots("cliproxy", snapshots);
    }
    const router = await startRouter();
    const chat = await openChat(routerModel(router.root, wire), "ada");
    await chat.say("hello");

    expect(router.sent).toHaveLength(1);
    expect(router.sent[0]?.metadata?.user_id).toBeUndefined();
    expect(router.sent[0]?.prompt_cache_key).toBeUndefined();
  });
});
