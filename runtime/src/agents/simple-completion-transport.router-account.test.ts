// One-shot calls (titles, compaction, the account Test, topic labels...) on a
// router account: the simple-completion shaper renames an anthropic-messages
// model's api so its effort and sign-in shaping run, and the router transport
// must still be asked for, and go out on, the real anthropic-messages wire.
// Before T-1206 the shaper's private api name reached the adapter, which knows
// only stock wires, so every such call was refused ("does not support routing
// kind chat") before it left Arc. The same name made the sign-in guard refuse
// such calls on a direct Claude sign-in.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../extensions/cliproxy/src/virtual-account-errors.js";
import type { PlayerOneConfig } from "../config/config.js";
import { saveAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { buildPlayerOneCompactorRequest, runPlayerOneCompactorCall } from "./compactor-call.js";
import { recordCustomApiWire } from "./custom-api-wire.js";
import { completeSimple } from "./pi-api-registry.js";
import { __testing as extraParamsTesting } from "./pi-embedded-runner/extra-params.js";
import { __testing as providerCapabilitiesTesting } from "./provider-capabilities.js";
import { accountProbeDeps, probeProviderAccount } from "./providers/account-probe.js";
import {
  clearVirtualAccountFailureTracesForTests,
  OutboundTransportError,
  prepareOutboundStreamCall,
} from "./providers/outbound-transport.js";
import { withStreamAuthProfileId } from "./providers/served-model-capture.js";
import { signInDestinationRefusal } from "./providers/sign-in-destination.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "./providers/virtual-account-adapter.js";
import { prepareModelForSimpleCompletion } from "./simple-completion-transport.js";

const ROUTER_ROOT = "http://127.0.0.1:8317";
const CLIENT_KEY = "router-client-test-value"; // secret-scan-ok: inert unit fixture
const DIRECT_KEY = "direct-test-value"; // secret-scan-ok: inert unit fixture
const ROUTER_PROFILE = "anthropic:via:cliproxy:a5";

vi.mock("./providers/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./providers/store.js")>();
  return {
    ...actual,
    getProvider: (id: string) =>
      id.trim().toLowerCase() === "cliproxy" ? { id: "cliproxy", baseUrl: `${ROUTER_ROOT}/v1` } : undefined,
  };
});

function routerStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
      [ROUTER_PROFILE]: {
        type: "api_key",
        provider: "anthropic",
        key: CLIENT_KEY,
        accountKind: "subscription",
        servedModels: ["claude-haiku-5-5"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a5",
          ref: "claude-d3.json",
          label: "CLIProxyAPI",
        },
      },
    },
  };
}

const HAIKU = {
  id: "claude-haiku-5-5",
  name: "Claude Haiku 5.5",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  contextWindow: 1_000_000,
  maxTokens: 64_000,
} as unknown as Model<Api>;

const CONTEXT: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

type Sent = { url: string; apiKeyHeader: string | null; body: Record<string, unknown> };
let sent: Sent[] = [];
let realFetch: typeof globalThis.fetch;
let agentDir: string;

function headerOf(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

beforeAll(() => {
  // Provider plugin hooks are not what this pins (request-contract.test-support.ts does the same).
  extraParamsTesting.setProviderRuntimeDepsForTest({
    prepareProviderExtraParams: () => undefined,
    wrapProviderStreamFn: () => undefined,
  });
  providerCapabilitiesTesting.setResolveProviderCapabilitiesWithPluginForTest(() => undefined);
});

afterAll(() => {
  extraParamsTesting.resetProviderRuntimeDepsForTest();
  providerCapabilitiesTesting.resetDepsForTests();
});

beforeEach(() => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "oneshot-router-wire-"));
  vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);
  saveAuthProfileStore(routerStore(), agentDir);
  clearVirtualAccountAdaptersForTests();
  clearCliProxyConnectionHealth();
  clearVirtualAccountFailureTracesForTests();
  registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  sent = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push({
      url,
      apiKeyHeader: headerOf(init, "x-api-key"),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    // Answer 400 so nothing is dispatched further; every adapter treats it as final.
    return Promise.resolve(new Response(JSON.stringify({ error: { message: "captured" } }), { status: 400 }));
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  clearVirtualAccountAdaptersForTests();
  clearCliProxyConnectionHealth();
  clearVirtualAccountFailureTracesForTests();
  fs.rmSync(agentDir, { recursive: true, force: true });
});

function expectSentToRouter(request: Sent | undefined): void {
  expect(request?.url).toBe(`${ROUTER_ROOT}/v1/messages`);
  expect(request?.apiKeyHeader).toBe(CLIENT_KEY);
  expect(request?.body.model).toBe("a5/claude-haiku-5-5");
}

describe("one-shot Claude calls on a router account (T-1206)", () => {
  it("a simple completion (titles, topic labels, helper chats) reaches the router on anthropic-messages with the account prefix, still shaped", async () => {
    const shapedModel = prepareModelForSimpleCompletion({ model: HAIKU, thinking: "low" });
    expect(shapedModel.api).not.toBe("anthropic-messages");

    await completeSimple(
      shapedModel,
      CONTEXT,
      withStreamAuthProfileId({ apiKey: CLIENT_KEY, maxTokens: 64, reasoning: "low" }, ROUTER_PROFILE),
    );

    expect(sent).toHaveLength(1);
    expectSentToRouter(sent[0]);
    // The row's shaping ran (anthropic-request-shape.ts): pi-ai alone sends a token budget for a level.
    expect(sent[0]?.body.thinking).toBeDefined();
    expect((sent[0]?.body.thinking as { budget_tokens?: unknown } | undefined)?.budget_tokens).toBeUndefined();
  });

  it("the same shaped call on a direct account is unchanged: the row's own host and id, no router prefix", async () => {
    const shapedModel = prepareModelForSimpleCompletion({ model: HAIKU, thinking: "low" });
    await completeSimple(shapedModel, CONTEXT, { apiKey: DIRECT_KEY, maxTokens: 64, reasoning: "low" });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent[0]?.apiKeyHeader).toBe(DIRECT_KEY);
    expect(sent[0]?.body.model).toBe("claude-haiku-5-5");
  });

  it("a compaction reaches the router on anthropic-messages with the account prefix", async () => {
    await runPlayerOneCompactorCall({
      request: buildPlayerOneCompactorRequest({
        systemInstruction: "Summarise.",
        userEnvelope: "<conversation>hello</conversation>",
        estimatedFixedInputTokens: 10,
        estimatedSourceInputTokens: 10,
      }),
      model: HAIKU,
      apiKey: CLIENT_KEY,
      signal: new AbortController().signal,
      contextWindowTokens: HAIKU.contextWindow, // secret-scan-ok: token budget
      complete: async (sendModel, sendContext, options) => {
        await completeSimple(sendModel, sendContext, withStreamAuthProfileId({ ...options }, ROUTER_PROFILE));
        const stop = new Error("captured");
        stop.name = "AbortError";
        throw stop;
      },
    }).catch((error: unknown) => {
      if (!(error instanceof Error && error.name === "AbortError")) {
        throw error;
      }
    });

    expect(sent).toHaveLength(1);
    expectSentToRouter(sent[0]);
  });

  it("the account Test of a Claude router account reaches the router on anthropic-messages with the account prefix", async () => {
    const saved = { ...accountProbeDeps };
    Object.assign(accountProbeDeps, {
      discoverAuthStorage: () => ({}),
      discoverModels: async () => ({}),
      resolveModelWithRegistry: () => HAIKU,
      getApiKeyForModel: async () => ({
        apiKey: CLIENT_KEY,
        profileId: ROUTER_PROFILE,
        mode: "api-key",
        source: "test",
      }),
      prepareProviderRuntimeAuth: async () => undefined,
    });
    try {
      await probeProviderAccount({
        config: {} as PlayerOneConfig,
        provider: "anthropic",
        model: HAIKU.id,
        profileId: ROUTER_PROFILE,
        timeoutMs: 5_000,
        maxTokens: 16,
      });
    } finally {
      Object.assign(accountProbeDeps, saved);
    }

    expect(sent).toHaveLength(1);
    expectSentToRouter(sent[0]);
  });

  it("a direct Claude sign-in may carry a shaped one-shot call to Anthropic's own API, and still not to any other address", () => {
    // Before T-1206 the sign-in guard read the shaper's private api name as a foreign API, so every one-shot
    // call (titles, compaction, the Test) on a direct Claude sign-in was refused before it was sent.
    const shapedDirect = prepareModelForSimpleCompletion({ model: HAIKU });
    expect(shapedDirect.api).not.toBe("anthropic-messages");
    expect(signInDestinationRefusal(shapedDirect, "oauth")).toBeUndefined();
    expect(signInDestinationRefusal(shapedDirect, "token")).toBeUndefined();

    const shapedElsewhere = prepareModelForSimpleCompletion({
      model: { ...HAIKU, baseUrl: "https://elsewhere.example" } as Model<Api>,
    });
    expect(signInDestinationRefusal(shapedElsewhere, "oauth")).toContain("elsewhere.example");

    // A custom api that names no stock wire (Vertex's, Ollama's) is still a foreign API to a sign-in.
    expect(signInDestinationRefusal({ ...HAIKU, api: "t1206-unregistered-api" }, "oauth")).toContain(
      "t1206-unregistered-api",
    );
  });

  it("fails closed, naming the profile, the api and both wires, when the adapter would serve a shaped call on another wire", () => {
    const api = "t1206-test-shaped:anthropic-messages" as Api;
    recordCustomApiWire(api, "anthropic-messages");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
        // The adapter serves this provider on openai-completions whatever it is asked for.
        "google-antigravity:via:cliproxy:a9": {
          type: "api_key",
          provider: "google-antigravity",
          key: CLIENT_KEY,
          accountKind: "subscription",
          servedModels: [],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a9",
            ref: "fixture.json",
            label: "CLIProxyAPI",
          },
        },
      },
    };
    const model = { ...HAIKU, provider: "google-antigravity", id: "fixture-model", api } as Model<Api>;

    let thrown: unknown;
    try {
      prepareOutboundStreamCall(
        model,
        { apiKey: CLIENT_KEY },
        { store, profileId: "google-antigravity:via:cliproxy:a9", kind: "chat", baseUrl: `${ROUTER_ROOT}/v1` },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OutboundTransportError);
    const error = thrown as OutboundTransportError;
    expect(error.reason).toBe("unsupported_wire");
    expect(error.profileId).toBe("google-antigravity:via:cliproxy:a9");
    expect(error.message).toContain("google-antigravity:via:cliproxy:a9");
    expect(error.message).toContain(api);
    expect(error.message).toContain("anthropic-messages");
    expect(error.message).toContain("openai-completions");
    expect(sent).toHaveLength(0);
  });
});
