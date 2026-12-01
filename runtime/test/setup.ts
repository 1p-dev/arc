import { afterAll, afterEach, beforeAll, vi } from "vitest";

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-ai")>();
  return {
    ...original,
    getOAuthApiKey: () => undefined,
    getOAuthProviders: () => [],
    loginOpenAICodex: vi.fn(),
  };
});

// Ensure Vitest environment is properly set
process.env.VITEST = "true";

// ---------------------------------------------------------------------------
// Hermetic-network guard (2026-08-19, #444/#452 fallout).
//
// Two suites were discovered fetching platform.claude.com live with synthetic
// refresh tokens: their provider fixtures sailed past a module mock after a
// dispatch change, and the real endpoint's HTTP 400 read as an ordinary test
// failure for an unknown number of runs. A unit test must never reach a real
// provider. This guard turns that rule from a review habit into a failure.
//
// Scope and honesty: it wraps global fetch only, so undici/http.request users
// bypass it; loopback stays allowed for suites that spawn their own servers;
// relative URLs pass through (same-process helpers). A suite that must talk to
// the outside world opts out per-process with PLAYER_ONE_TEST_ALLOW_NETWORK=1
// and says why in the test file.
// ---------------------------------------------------------------------------
const HERMETIC_REAL_FETCH = globalThis.fetch;
// NB: URL.hostname returns IPv6 literals WITH their brackets -- new URL(
// "http://[::1]:8080/").hostname === "[::1]" -- so a bare "::1" entry here can
// never match anything and IPv6 loopback reads as an external host. Both forms
// are listed, and hermeticHostname() strips brackets as well, so neither spelling
// depends on the other staying correct.
const HERMETIC_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

function hermeticHostname(input: RequestInfo | URL): string | undefined {
  try {
    if (typeof input === "string") {
      return new URL(input).hostname;
    }
    if (input instanceof URL) {
      return input.hostname;
    }
    if (typeof Request !== "undefined" && input instanceof Request) {
      return new URL(input.url).hostname;
    }
  } catch {
    // Relative or unparsable: not an external host.
  }
  return undefined;
}

// Strip the brackets Node puts around IPv6 literals so "[::1]" and "::1" are the
// same host to the loopback check.
function hermeticNormalizeHost(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

if (process.env.PLAYER_ONE_TEST_ALLOW_NETWORK !== "1" && typeof HERMETIC_REAL_FETCH === "function") {
  globalThis.fetch = function hermeticGuardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const hostname = hermeticHostname(input);
    if (hostname && !HERMETIC_LOOPBACK_HOSTS.has(hermeticNormalizeHost(hostname))) {
      return Promise.reject(
        new Error(
          `Hermetic test violation: fetch to "${hostname}" from a unit test. ` +
            "Mock the module or inject fetchFn; a real provider must never see test traffic. " +
            "A deliberately non-hermetic suite sets PLAYER_ONE_TEST_ALLOW_NETWORK=1 and documents why.",
        ),
      );
    }
    return HERMETIC_REAL_FETCH.call(globalThis, input, init);
  } as typeof fetch;
}
// Config validation walks plugin manifests; keep an aggressive cache in tests to avoid
// repeated filesystem discovery across suites/workers.
process.env.PLAYER_ONE_PLUGIN_MANIFEST_CACHE_MS ??= "60000";
// Vitest vm forks can load transitive lockfile helpers many times per worker.
// Raise listener budget to avoid noisy MaxListeners warnings and warning-stack overhead.
const TEST_PROCESS_MAX_LISTENERS = 128;
if (process.getMaxListeners() > 0 && process.getMaxListeners() < TEST_PROCESS_MAX_LISTENERS) {
  process.setMaxListeners(TEST_PROCESS_MAX_LISTENERS);
}

// IMPORTANT: this setup file must not STATICALLY import runtime Player One
// modules (anything under src/ with runtime exports). Setup executes before
// each test file registers its vi.mock factories, so a static import here
// instantiates the module's entire dependency graph UNMOCKED; call sites
// inside that graph then keep real bindings for the whole worker and the
// test's mocks silently never apply (dead mocks -- e.g. the auth-profiles
// store graph via models-config -> providers -> oauth -> vault). Type-only
// imports are fine (they erase at compile time). Runtime helpers are imported
// lazily inside hooks below, which run after the test file's mocks exist.
import { createTopLevelChannelReplyToModeResolver } from "../src/channels/plugins/threading-helpers.js"; // type-only deps; safe
import type { ChannelId, ChannelOutboundAdapter, ChannelPlugin } from "../src/channels/plugins/types.js";
import type { PlayerOneConfig } from "../src/config/config.js";
import type { OutboundSendDeps } from "../src/infra/outbound/deliver.js";
import type { PluginRegistry } from "../src/plugins/registry.js";
import { withIsolatedTestHome } from "./test-env.js";

// Set HOME/state isolation before importing any runtime Player One modules.
const testEnv = withIsolatedTestHome();

afterAll(() => {
  testEnv.cleanup();
});

// A test file may mock one of the reset-helper modules with a partial factory.
// Vitest's mocked-module namespace throws on ACCESS of a missing export (not
// just on call), so both the import and the property access sit inside the
// try. A mocked-away reset helper simply means there is no real module state
// to reset, so skipping is correct.
async function callOptionalReset(load: () => Promise<unknown>, name: string): Promise<void> {
  try {
    const mod = (await load()) as Record<string, unknown>;
    const fn = mod[name];
    if (typeof fn === "function") {
      (fn as () => void)();
    }
  } catch {
    // Mocked without this export, or the module itself is mocked to throw.
  }
}

async function runLazyTestResets(): Promise<void> {
  await Promise.all([
    callOptionalReset(() => import("../src/agents/context.js"), "resetContextWindowCacheForTest"),
    callOptionalReset(() => import("../src/infra/file-lock.js"), "resetFileLockStateForTest"),
    callOptionalReset(() => import("../src/agents/models-config.js"), "resetModelsJsonReadyCacheForTest"),
    callOptionalReset(() => import("../src/agents/session-write-lock.js"), "resetSessionWriteLockStateForTest"),
    // Reset the SQLite session store + migration markers between tests. The
    // test DB is a shared :memory: instance and every fixture shares the
    // "main" agent namespace, so without this a prior test's migration marker
    // + rows leak.
    callOptionalReset(() => import("../src/config/sessions/store.js"), "clearSessionStoreCacheForTest"),
  ]);
}

const REGISTRY_STATE = Symbol.for("player-one.pluginRegistryState");

type RegistryState = {
  registry: PluginRegistry | null;
  httpRouteRegistry: PluginRegistry | null;
  httpRouteRegistryPinned: boolean;
  key: string | null;
  version: number;
};

type TestChannelRegistration = {
  pluginId: string;
  plugin: unknown;
  source: string;
};

const globalRegistryState = (() => {
  const globalState = globalThis as typeof globalThis & {
    [REGISTRY_STATE]?: RegistryState;
  };
  if (!globalState[REGISTRY_STATE]) {
    globalState[REGISTRY_STATE] = {
      registry: null,
      httpRouteRegistry: null,
      httpRouteRegistryPinned: false,
      key: null,
      version: 0,
    };
  }
  return globalState[REGISTRY_STATE];
})();

const pickSendFn = (id: ChannelId, deps?: OutboundSendDeps) => {
  return deps?.[id] as ((...args: unknown[]) => Promise<unknown>) | undefined;
};

function resolveSlackStubReplyToMode(params: {
  cfg: PlayerOneConfig;
  chatType?: string | null;
}): "off" | "first" | "all" {
  const entry = (
    params.cfg.channels as
      | Record<
          string,
          {
            replyToMode?: "off" | "first" | "all";
            replyToModeByChatType?: Partial<Record<"direct" | "group" | "channel", "off" | "first" | "all">>;
            dm?: { replyToMode?: "off" | "first" | "all" };
          }
        >
      | undefined
  )?.slack;
  const normalizedChatType = params.chatType?.trim().toLowerCase();
  if (normalizedChatType === "direct" || normalizedChatType === "group" || normalizedChatType === "channel") {
    const byChatType = entry?.replyToModeByChatType?.[normalizedChatType];
    if (byChatType) {
      return byChatType;
    }
    if (normalizedChatType === "direct" && entry?.dm?.replyToMode) {
      return entry.dm.replyToMode;
    }
  }
  return entry?.replyToMode ?? "off";
}

const createStubOutbound = (
  id: ChannelId,
  deliveryMode: ChannelOutboundAdapter["deliveryMode"] = "direct",
): ChannelOutboundAdapter => ({
  deliveryMode,
  sendText: async ({ deps, to, text }) => {
    const send = pickSendFn(id, deps);
    if (send) {
      // oxlint-disable-next-line typescript/no-explicit-any
      const result = (await send(to, text, { verbose: false } as any)) as {
        messageId: string;
      };
      return { channel: id, ...result };
    }
    return { channel: id, messageId: "test" };
  },
  sendMedia: async ({ deps, to, text, mediaUrl }) => {
    const send = pickSendFn(id, deps);
    if (send) {
      // oxlint-disable-next-line typescript/no-explicit-any
      const result = (await send(to, text, { verbose: false, mediaUrl } as any)) as {
        messageId: string;
      };
      return { channel: id, ...result };
    }
    return { channel: id, messageId: "test" };
  },
});

const createStubPlugin = (params: {
  id: ChannelId;
  label?: string;
  aliases?: string[];
  deliveryMode?: ChannelOutboundAdapter["deliveryMode"];
  preferSessionLookupForAnnounceTarget?: boolean;
  resolveReplyToMode?: (params: {
    cfg: PlayerOneConfig;
    accountId?: string | null;
    chatType?: string | null;
  }) => "off" | "first" | "all";
}): ChannelPlugin => ({
  id: params.id,
  meta: {
    id: params.id,
    label: params.label ?? String(params.id),
    selectionLabel: params.label ?? String(params.id),
    docsPath: `/channels/${params.id}`,
    blurb: "test stub.",
    aliases: params.aliases,
    preferSessionLookupForAnnounceTarget: params.preferSessionLookupForAnnounceTarget,
  },
  capabilities: { chatTypes: ["direct", "group"] },
  threading: params.resolveReplyToMode
    ? {
        resolveReplyToMode: params.resolveReplyToMode,
      }
    : undefined,
  config: {
    listAccountIds: (cfg: PlayerOneConfig) => {
      const channels = cfg.channels as Record<string, unknown> | undefined;
      const entry = channels?.[params.id];
      if (!entry || typeof entry !== "object") {
        return [];
      }
      const accounts = (entry as { accounts?: Record<string, unknown> }).accounts;
      const ids = accounts ? Object.keys(accounts).filter(Boolean) : [];
      return ids.length > 0 ? ids : ["default"];
    },
    resolveAccount: (cfg: PlayerOneConfig, accountId?: string | null) => {
      const channels = cfg.channels as Record<string, unknown> | undefined;
      const entry = channels?.[params.id];
      if (!entry || typeof entry !== "object") {
        return {};
      }
      const accounts = (entry as { accounts?: Record<string, unknown> }).accounts;
      const match = accountId ? accounts?.[accountId] : undefined;
      return (match && typeof match === "object") || typeof match === "string" ? match : entry;
    },
    isConfigured: async (_account, cfg: PlayerOneConfig) => {
      const channels = cfg.channels as Record<string, unknown> | undefined;
      return Boolean(channels?.[params.id]);
    },
  },
  outbound: createStubOutbound(params.id, params.deliveryMode),
});

const createTestRegistry = (channels: TestChannelRegistration[] = []): PluginRegistry => ({
  plugins: [],
  tools: [],
  hooks: [],
  typedHooks: [],
  channels: channels as unknown as PluginRegistry["channels"],
  channelSetups: channels.map((entry) => ({
    pluginId: entry.pluginId,
    plugin: entry.plugin as PluginRegistry["channelSetups"][number]["plugin"],
    source: entry.source,
    enabled: true,
  })),
  providers: [],
  speechProviders: [],
  mediaUnderstandingProviders: [],
  imageGenerationProviders: [],
  webSearchProviders: [],
  gatewayHandlers: {},
  httpRoutes: [],
  cliRegistrars: [],
  services: [],
  commands: [],
  conversationBindingResolvedHandlers: [],
  diagnostics: [],
});

const createDefaultRegistry = () =>
  createTestRegistry([
    {
      pluginId: "discord",
      plugin: createStubPlugin({
        id: "discord",
        label: "Discord",
        resolveReplyToMode: createTopLevelChannelReplyToModeResolver("discord"),
      }),
      source: "test",
    },
    {
      pluginId: "slack",
      plugin: createStubPlugin({
        id: "slack",
        label: "Slack",
        resolveReplyToMode: ({ cfg, chatType }) => resolveSlackStubReplyToMode({ cfg, chatType }),
      }),
      source: "test",
    },
    {
      pluginId: "telegram",
      plugin: {
        ...createStubPlugin({
          id: "telegram",
          label: "Telegram",
          resolveReplyToMode: createTopLevelChannelReplyToModeResolver("telegram"),
        }),
        status: {
          buildChannelSummary: async () => ({
            configured: false,
            tokenSource: process.env.TELEGRAM_BOT_TOKEN ? "env" : "none",
          }),
        },
      },
      source: "test",
    },
    {
      pluginId: "whatsapp",
      plugin: createStubPlugin({
        id: "whatsapp",
        label: "WhatsApp",
        deliveryMode: "gateway",
        preferSessionLookupForAnnounceTarget: true,
      }),
      source: "test",
    },
    {
      pluginId: "signal",
      plugin: createStubPlugin({ id: "signal", label: "Signal" }),
      source: "test",
    },
    {
      pluginId: "imessage",
      plugin: createStubPlugin({ id: "imessage", label: "iMessage", aliases: ["imsg"] }),
      source: "test",
    },
  ]);

let materializedDefaultPluginRegistry: PluginRegistry | null = null;

function getDefaultPluginRegistry(): PluginRegistry {
  materializedDefaultPluginRegistry ??= createDefaultRegistry();
  return materializedDefaultPluginRegistry;
}

// Most unit suites never touch the plugin registry. Keep the default test registry
// behind a lazy proxy so those files avoid allocating channel fixtures up front.
const DEFAULT_PLUGIN_REGISTRY = new Proxy({} as PluginRegistry, {
  defineProperty(_target, property, attributes) {
    return Reflect.defineProperty(getDefaultPluginRegistry() as object, property, attributes);
  },
  deleteProperty(_target, property) {
    return Reflect.deleteProperty(getDefaultPluginRegistry() as object, property);
  },
  get(_target, property, receiver) {
    return Reflect.get(getDefaultPluginRegistry() as object, property, receiver);
  },
  getOwnPropertyDescriptor(_target, property) {
    return Reflect.getOwnPropertyDescriptor(getDefaultPluginRegistry() as object, property);
  },
  has(_target, property) {
    return Reflect.has(getDefaultPluginRegistry() as object, property);
  },
  ownKeys() {
    return Reflect.ownKeys(getDefaultPluginRegistry() as object);
  },
  set(_target, property, value, receiver) {
    return Reflect.set(getDefaultPluginRegistry() as object, property, value, receiver);
  },
});

function installDefaultPluginRegistry(): void {
  globalRegistryState.registry = DEFAULT_PLUGIN_REGISTRY;
  if (!globalRegistryState.httpRouteRegistryPinned) {
    globalRegistryState.httpRouteRegistry = DEFAULT_PLUGIN_REGISTRY;
  }
}

beforeAll(async () => {
  await callOptionalReset(() => import("../src/infra/warning-filter.js"), "installProcessWarningFilter");
  installDefaultPluginRegistry();
});

// Mirrors SOURCE_PLUGIN_LOAD_VIOLATIONS_KEY in src/plugins/vitest-source-plugin-load.ts,
// read here by key so this file imports no runtime module.
const SOURCE_PLUGIN_LOAD_VIOLATIONS_KEY = Symbol.for("player-one.test.sourcePluginLoadViolations");

/** In refuse mode, fails the test that loaded a bundled plugin from source through jiti, though the loader swallowed the throw. */
function failOnSourcePluginLoad(): void {
  const store = globalThis as Record<symbol, string[] | undefined>;
  const refused = store[SOURCE_PLUGIN_LOAD_VIOLATIONS_KEY];
  if (refused && refused.length > 0) {
    const messages = refused.splice(0, refused.length);
    throw new Error(messages.join("\n"));
  }
}

afterEach(async () => {
  await runLazyTestResets();
  if (globalRegistryState.registry !== DEFAULT_PLUGIN_REGISTRY) {
    installDefaultPluginRegistry();
    globalRegistryState.key = null;
    globalRegistryState.version += 1;
  }
  // Last, after the shared cleanup, so a refused test still leaves the next one a clean slate.
  failOnSourcePluginLoad();
});

afterAll(async () => {
  await Promise.all([
    callOptionalReset(() => import("../src/infra/file-lock.js"), "resetFileLockStateForTest"),
    callOptionalReset(() => import("../src/agents/session-write-lock.js"), "resetSessionWriteLockStateForTest"),
  ]);
});
