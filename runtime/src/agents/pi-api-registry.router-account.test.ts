import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// T-1206, path 1: Arc's translated endpoints (protocol-proxy-inference.ts) and a harness's list
// (harness-pool/translated.ts) send through `getBuiltInApiProvider`, the fixed adapters. A call tagged with a router
// account (`anthropic:via:cliproxy:a5`) carries the router's client key, which must go to the router alone. Before the
// fix the fixed adapters ignored the tag and sent that key to api.anthropic.com.

const fixtures = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as Record<string, unknown>,
}));

vi.mock("./auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/store.js")>();
  return { ...actual, ensureAuthProfileStore: () => fixtures.store };
});

// The router connection's address comes from its provider row (router-credential-binding.ts).
vi.mock("./providers/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./providers/store.js")>();
  return {
    ...actual,
    getProvider: (id: string) =>
      id === "cliproxy"
        ? {
            id: "cliproxy",
            type: "cliproxy",
            enabled: true,
            discovery: false,
            position: 0,
            baseUrl: "http://127.0.0.1:8317/v1",
            createdAt: 1,
            updatedAt: 1,
          }
        : undefined,
  };
});

import { createCliProxyVirtualAccountAdapter } from "../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../extensions/cliproxy/src/virtual-account-errors.js";
import { getBuiltInApiProvider } from "./pi-api-registry.js";
import { readInternalServedAccount, withStreamAuthProfileId } from "./providers/served-model-capture.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "./providers/virtual-account-adapter.js";

const ROUTER_ORIGIN = "http://127.0.0.1:8317";
const ROUTER_KEY = "router-client-key-fixture-0001"; // secret-scan-ok: inert test fixture
const DIRECT_KEY = "direct-anthropic-key-fixture-0001"; // secret-scan-ok: inert test fixture
const A5 = "anthropic:via:cliproxy:a5";

const model = {
  id: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 1_024,
} as Model<Api>;

const context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as unknown as Context;

function routerStore(): Record<string, unknown> {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: ROUTER_KEY,
      },
      [A5]: {
        type: "api_key",
        provider: "anthropic",
        key: ROUTER_KEY,
        accountKind: "subscription",
        servedModels: [],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a5",
          ref: "auth-idx-005",
          label: "CLIProxyAPI",
        },
      },
      "anthropic:default": {
        type: "api_key",
        provider: "anthropic",
        key: DIRECT_KEY,
      },
    },
  };
}

type Sent = { url: string; headers: Headers };

function stubFetch(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
      sent.push({ url, headers });
      // A non-retryable refusal: the call ends at once and the SDK does not try again.
      return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return sent;
}

async function send(profileId: string, apiKey: string): Promise<void> {
  const options = withStreamAuthProfileId({ apiKey } as Record<string, unknown>, profileId);
  const adapter = getBuiltInApiProvider("anthropic-messages");
  if (!adapter) {
    throw new Error("the fixed anthropic-messages adapter is missing");
  }
  try {
    const events = adapter.stream(model, context, options as never);
    // The refusal may come back as an error message; where the request went is what is checked.
    await events.result();
  } catch {
    // A thrown refusal is fine too.
  }
}

describe("the fixed adapters send a router account's key to its router alone (T-1206)", () => {
  beforeEach(() => {
    fixtures.store = routerStore();
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    vi.unstubAllGlobals();
  });

  it("a call tagged with a router account goes to the router, never to api.anthropic.com", async () => {
    const sent = stubFetch();

    await send(A5, ROUTER_KEY);

    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) {
      expect(new URL(request.url).origin).toBe(ROUTER_ORIGIN);
    }
    expect(sent.some((request) => new URL(request.url).hostname === "api.anthropic.com")).toBe(false);
  });

  it("a call tagged with a direct account still goes to api.anthropic.com with its own key", async () => {
    const sent = stubFetch();

    await send("anthropic:default", DIRECT_KEY);

    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) {
      expect(new URL(request.url).hostname).toBe("api.anthropic.com");
    }
    expect(sent.some((request) => new URL(request.url).origin === ROUTER_ORIGIN)).toBe(false);
    const sentKey = sent[0]?.headers.get("x-api-key") ?? sent[0]?.headers.get("authorization") ?? "";
    expect(sentKey).toContain(DIRECT_KEY);
  });

  it("links the router call's final message to the router account it was sent as, off the message", async () => {
    stubFetch();
    const adapter = getBuiltInApiProvider("anthropic-messages");
    const options = withStreamAuthProfileId({ apiKey: ROUTER_KEY } as Record<string, unknown>, A5);
    const message = await adapter!.stream(model, context, options as never).result();
    expect(message.stopReason).toBe("error");
    expect(readInternalServedAccount(message)).toBe(A5);
    expect(JSON.stringify(message)).not.toContain(A5);
  });
});
