import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { registerApiProvider, stream, streamSimple, unregisterApiProviders } from "../pi-api-registry.js";
import { createOutboundTransportStreamWrapper, resolveOutboundTransport } from "./outbound-transport.js";
import { recordRouterKeyRotation, resetRouterKeyRotationsForTests } from "./router-key-rotation.js";
import { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } from "./virtual-account-adapter.js";

// T-1206: every send path asks the rotation map before a router key leaves. A router account's call goes through
// `resolveOutboundTransport`; a call on the router connection itself is direct, and its own key is swapped where the
// direct stream paths hand it on.

const OLD = "fake-old-router-client-key-0001"; // secret-scan-ok: test fake
const NEW = "fake-new-router-client-key-0001"; // secret-scan-ok: test fake
const ROUTER = "http://127.0.0.1:8317/v1";
const A5 = "anthropic:via:cliproxy:a5";

const store: AuthProfileStore = {
  version: 1,
  profiles: {
    "cliproxy:default": { type: "api_key", provider: "cliproxy", key: OLD },
    [A5]: {
      type: "api_key",
      provider: "anthropic",
      key: OLD,
      accountKind: "subscription",
      servedModels: ["claude-opus-5-5"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a5",
        ref: "r5",
        label: "CLIProxyAPI",
      },
    } as AuthProfileStore["profiles"][string],
  },
};

const routerModel = {
  id: "gpt-x",
  name: "gpt-x",
  provider: "cliproxy",
  api: "t1206-test-api",
  baseUrl: ROUTER,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
} as unknown as Model<Api>;

describe("router key rotation at the send paths", () => {
  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    resetRouterKeyRotationsForTests();
  });
  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    resetRouterKeyRotationsForTests();
    unregisterApiProviders("t1206-test");
  });

  it("a router account's call sends the current key in place of a retired one, from its token or its store", () => {
    const before = resolveOutboundTransport(store, A5, "anthropic/claude-opus-5-5", "chat", {
      clientToken: OLD,
      baseUrl: ROUTER,
    });
    expect(before.ok && before.mode === "virtual" ? before.token : undefined).toBe(OLD);

    recordRouterKeyRotation({ connectionProfileId: "cliproxy:default", retiredKey: OLD, currentKey: NEW });
    const fromToken = resolveOutboundTransport(store, A5, "anthropic/claude-opus-5-5", "chat", {
      clientToken: OLD,
      baseUrl: ROUTER,
    });
    expect(fromToken.ok && fromToken.mode === "virtual" ? fromToken.token : undefined).toBe(NEW);
    const fromStore = resolveOutboundTransport(store, A5, "anthropic/claude-opus-5-5", "chat", { baseUrl: ROUTER });
    expect(fromStore.ok && fromStore.mode === "virtual" ? fromStore.token : undefined).toBe(NEW);
  });

  it("another connection's retirement never changes this connection's key", () => {
    recordRouterKeyRotation({ connectionProfileId: "cliproxy:other", retiredKey: OLD, currentKey: NEW });
    const resolved = resolveOutboundTransport(store, A5, "anthropic/claude-opus-5-5", "chat", {
      clientToken: OLD,
      baseUrl: ROUTER,
    });
    expect(resolved.ok && resolved.mode === "virtual" ? resolved.token : undefined).toBe(OLD);
  });

  it("a direct call on the router connection through the stream wrapper sends the current key", () => {
    recordRouterKeyRotation({ connectionProfileId: "cliproxy:default", retiredKey: OLD, currentKey: NEW });
    const sent: Array<string | undefined> = [];
    const wrapped = createOutboundTransportStreamWrapper(
      ((_model: unknown, _context: unknown, options?: { apiKey?: string }) => {
        sent.push(options?.apiKey);
        return createAssistantMessageEventStream();
      }) as never,
      { store, profileId: "cliproxy:default" },
    );
    void wrapped(routerModel as never, { messages: [] } as Context, { apiKey: OLD } as never);
    void wrapped(routerModel as never, { messages: [] } as Context, { apiKey: "unrelated-key-0001" } as never); // secret-scan-ok: test fake
    expect(sent).toEqual([NEW, "unrelated-key-0001"]);
  });

  it("a direct call through the registry's stream and streamSimple sends the current key", () => {
    const sent: Array<string | undefined> = [];
    registerApiProvider(
      {
        api: "t1206-test-api" as Api,
        stream: (_model, _context, options) => {
          sent.push(`stream ${options?.apiKey}`);
          return createAssistantMessageEventStream();
        },
        streamSimple: (_model, _context, options) => {
          sent.push(`streamSimple ${options?.apiKey}`);
          return createAssistantMessageEventStream();
        },
      },
      "t1206-test",
    );
    recordRouterKeyRotation({ connectionProfileId: "cliproxy:default", retiredKey: OLD, currentKey: NEW });
    void stream(routerModel, { messages: [] }, { apiKey: OLD });
    void streamSimple(routerModel, { messages: [] }, { apiKey: OLD });
    expect(sent).toEqual([`stream ${NEW}`, `streamSimple ${NEW}`]);
  });
});
