import fs from "node:fs";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../../test/helpers/models.js";
import { loadOrCreateDeviceIdentity, readDeviceIdentityId } from "../../infra/device-identity.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import type { OpenAIWebSocketManager } from "../openai-ws-connection.js";
import { __testing as wsStreamTesting, createOpenAIWebSocketStreamFn, releaseWsSession } from "../openai-ws-stream.js";
import {
  __testing as promptCacheKeyTesting,
  agentPromptCacheKey,
  createAgentPromptCacheKeyWrapper,
  promptCacheRoutingKey,
  resolvePromptCacheScope,
} from "./prompt-cache-key.js";
import { createOpenRouterWrapper } from "../../../extensions/openrouter/stream.js";
import { createXaiPromptCacheAffinityWrapper } from "../../../extensions/xai/stream.js";

/**
 * One prompt cache key per instance, agent, provider and model (#849). The
 * payload-level proof that two chats of one agent then share a cache is in
 * prompt-cache-prefix.test.ts; this file pins the key itself and every seam that
 * carries it.
 */

const MODEL_ID = fixtureModel("api-flagship").id;
const OTHER_MODEL_ID = fixtureModel("api-mini").id;
const KEY_SHAPE = /^player-one-[A-Za-z0-9_-]{43}$/;

function responsesModel(provider = "openai"): Model<"openai-responses"> {
  return { api: "openai-responses", provider, id: MODEL_ID } as Model<"openai-responses">;
}

/** A base stream that hands the adapter's payload to onPayload and records what it saw. */
function recordingBase(payload: () => Record<string, unknown>) {
  const seen: { payloads: Record<string, unknown>[]; options: unknown[] } = { payloads: [], options: [] };
  const base: StreamFn = (model, _context, options) => {
    seen.options.push(options);
    const body = payload();
    options?.onPayload?.(body, model);
    seen.payloads.push(body);
    return createAssistantMessageEventStream();
  };
  return { base, seen };
}

beforeEach(() => {
  promptCacheKeyTesting.resetPromptCacheScopeForTest();
});

describe("agentPromptCacheKey", () => {
  const params = { agentId: "main", provider: "openai-codex", modelId: MODEL_ID, scope: "device:abc" };

  it("is one opaque key, inside OpenAI's 64 characters, that names no agent", () => {
    const key = agentPromptCacheKey(params);
    expect(key).toMatch(KEY_SHAPE);
    expect(key.length).toBeLessThanOrEqual(64);
    expect(key).not.toContain("main");
    expect(agentPromptCacheKey(params)).toBe(key);
  });

  it("separates instances, agents, providers and models, and nothing else", () => {
    const key = agentPromptCacheKey(params);
    expect(agentPromptCacheKey({ ...params, scope: "device:other" })).not.toBe(key);
    expect(agentPromptCacheKey({ ...params, agentId: "helper" })).not.toBe(key);
    expect(agentPromptCacheKey({ ...params, provider: "openai" })).not.toBe(key);
    expect(agentPromptCacheKey({ ...params, modelId: OTHER_MODEL_ID })).not.toBe(key);
  });
});

describe("resolvePromptCacheScope", () => {
  it("is the persisted device id, so a restart keeps the key and its warm cache", async () => {
    await withTempDir("player-one-prompt-cache-scope-", async (stateDir) => {
      await withEnvAsync({ PLAYER_ONE_STATE_DIR: stateDir }, async () => {
        const identity = loadOrCreateDeviceIdentity(path.join(stateDir, "identity", "device.json"));
        const scope = resolvePromptCacheScope();
        expect(scope).toBe(`device:${identity.deviceId}`);
        const key = agentPromptCacheKey({ agentId: "main", provider: "openai-codex", modelId: MODEL_ID });

        // A restart: nothing remembered, the identity read again from disk.
        promptCacheKeyTesting.resetPromptCacheScopeForTest();
        expect(resolvePromptCacheScope()).toBe(scope);
        expect(agentPromptCacheKey({ agentId: "main", provider: "openai-codex", modelId: MODEL_ID })).toBe(key);
      });
    });
  });

  it("stands in with the host and state dir when there is no identity, and never mints one", async () => {
    await withTempDir("player-one-prompt-cache-scope-", async (stateDir) => {
      await withEnvAsync({ PLAYER_ONE_STATE_DIR: stateDir }, async () => {
        const fallback = resolvePromptCacheScope();
        expect(fallback).toMatch(/^host:/);
        expect(fallback).toContain(stateDir);
        expect(readDeviceIdentityId()).toBeUndefined();
        expect(fs.existsSync(path.join(stateDir, "identity", "device.json"))).toBe(false);
      });
    });
  });

  it("reads the identity file once per process, not once per request", async () => {
    await withTempDir("player-one-prompt-cache-scope-", async (stateDir) => {
      await withEnvAsync({ PLAYER_ONE_STATE_DIR: stateDir }, async () => {
        const identityPath = path.join(stateDir, "identity", "device.json");
        loadOrCreateDeviceIdentity(identityPath);
        const readFileSync = vi.spyOn(fs, "readFileSync");
        try {
          const stack = createAgentPromptCacheKeyWrapper(
            recordingBase(() => ({ prompt_cache_key: "chat" })).base,
            "main",
          );
          void stack(responsesModel(), { messages: [] } as Context, { sessionId: "chat-a" });
          void stack(responsesModel(), { messages: [] } as Context, { sessionId: "chat-b" });
          const identityReads = readFileSync.mock.calls.filter(([file]) => String(file) === identityPath);
          expect(identityReads).toHaveLength(1);
        } finally {
          readFileSync.mockRestore();
        }
      });
    });
  });
});

describe("createAgentPromptCacheKeyWrapper", () => {
  it("rewrites the adapter's per-chat prompt_cache_key to the agent's key", () => {
    const keys = ["chat-a", "chat-b"].map((sessionId) => {
      const { base, seen } = recordingBase(() => ({ prompt_cache_key: sessionId }));
      void createAgentPromptCacheKeyWrapper(base, "main")(responsesModel(), { messages: [] } as Context, { sessionId });
      return seen.payloads[0]?.prompt_cache_key;
    });
    expect(keys[0]).toMatch(KEY_SHAPE);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[0]).toBe(agentPromptCacheKey({ agentId: "main", provider: "openai", modelId: MODEL_ID }));
  });

  it("adds no key where the adapter set none (retention none, a stripped endpoint)", () => {
    const { base, seen } = recordingBase(() => ({ input: [] }));
    void createAgentPromptCacheKeyWrapper(base, "main")(responsesModel(), { messages: [] } as Context, {
      sessionId: "chat-a",
    });
    expect(seen.payloads[0]).toEqual({ input: [] });
  });

  it("hands the inner wrappers the key and leaves the chat's session id alone", () => {
    const { base, seen } = recordingBase(() => ({}));
    void createAgentPromptCacheKeyWrapper(base, "main")(responsesModel(), { messages: [] } as Context, {
      sessionId: "chat-a",
    });
    const options = seen.options[0] as { sessionId?: string; promptCacheKey?: string };
    expect(options.sessionId).toBe("chat-a");
    expect(options.promptCacheKey).toBe(
      agentPromptCacheKey({ agentId: "main", provider: "openai", modelId: MODEL_ID }),
    );
    expect(promptCacheRoutingKey(options)).toBe(options.promptCacheKey);
  });

  it("changes nothing without an agent id", () => {
    const { base, seen } = recordingBase(() => ({ prompt_cache_key: "chat-a" }));
    void createAgentPromptCacheKeyWrapper(base, undefined)(responsesModel(), { messages: [] } as Context, {
      sessionId: "chat-a",
    });
    expect(seen.payloads[0]?.prompt_cache_key).toBe("chat-a");
    expect(promptCacheRoutingKey({ sessionId: " chat-a " })).toBe("chat-a");
  });
});

describe("the routing hints the runtime sets carry the agent's key", () => {
  it("xAI's conversation header", () => {
    let headers: Record<string, string> | undefined;
    const base: StreamFn = (_model, _context, options) => {
      headers = options?.headers as Record<string, string> | undefined;
      return createAssistantMessageEventStream();
    };
    const model = { api: "openai-completions", provider: "xai", id: MODEL_ID } as Model<"openai-completions">;
    const stack = createAgentPromptCacheKeyWrapper(createXaiPromptCacheAffinityWrapper(base), "main");
    void stack(model, { messages: [] } as Context, { sessionId: "chat-a" });
    expect(headers?.["x-grok-conv-id"]).toBe(
      agentPromptCacheKey({ agentId: "main", provider: "xai", modelId: MODEL_ID }),
    );
  });

  it("OpenRouter's sticky-routing session_id", () => {
    const { base, seen } = recordingBase(() => ({ messages: [] }));
    const model = { api: "openai-completions", provider: "openrouter", id: MODEL_ID } as Model<"openai-completions">;
    const stack = createAgentPromptCacheKeyWrapper(createOpenRouterWrapper(base), "main");
    void stack(model, { messages: [] } as Context, { sessionId: "chat-a" });
    expect(seen.payloads[0]?.session_id).toBe(
      agentPromptCacheKey({ agentId: "main", provider: "openrouter", modelId: MODEL_ID }),
    );
  });
});

describe("the runtime's own Responses WebSocket stream", () => {
  type Sent = Record<string, unknown>;
  let sent: Sent[] = [];

  /** Just enough of a connection: it accepts one request and completes it. */
  function fakeManager(): OpenAIWebSocketManager {
    const listeners: Array<(event: unknown) => void> = [];
    return {
      previousResponseId: null,
      connect: async () => {},
      isConnected: () => true,
      on: () => {},
      off: () => {},
      close: () => {},
      onMessage: (handler: (event: unknown) => void) => {
        listeners.push(handler);
        return () => {};
      },
      send: (event: Sent) => {
        sent.push(event);
        queueMicrotask(() => {
          for (const listener of listeners) {
            listener({
              type: "response.completed",
              response: { id: `resp_${sent.length}`, object: "response", status: "completed", output: [], usage: {} },
            });
          }
        });
      },
    } as unknown as OpenAIWebSocketManager;
  }

  beforeEach(() => {
    sent = [];
    wsStreamTesting.setDepsForTest({ createManager: fakeManager });
  });

  afterEach(() => {
    wsStreamTesting.setDepsForTest(undefined);
    releaseWsSession("ws-chat-a");
    releaseWsSession("ws-chat-b");
  });

  async function sendFirstTurn(sessionId: string, options: Record<string, unknown> = {}): Promise<Sent> {
    const stack = createAgentPromptCacheKeyWrapper(createOpenAIWebSocketStreamFn("sk-test", sessionId), "main");
    const model = { ...responsesModel(), input: ["text"] } as unknown as Model<"openai-responses">;
    const stream = await stack(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as Context, {
      sessionId,
      ...options,
    });
    for await (const _ of stream) {
      // drain
    }
    return sent.at(-1) as Sent;
  }

  it("sends every chat of an agent under the agent's key", async () => {
    const first = await sendFirstTurn("ws-chat-a");
    const second = await sendFirstTurn("ws-chat-b");
    expect(first.prompt_cache_key).toBe(
      agentPromptCacheKey({ agentId: "main", provider: "openai", modelId: MODEL_ID }),
    );
    expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
  });

  it("still sends no key when retention is none", async () => {
    const request = await sendFirstTurn("ws-chat-a", { cacheRetention: "none" });
    expect(request).not.toHaveProperty("prompt_cache_key");
  });
});
