import { createRequire } from "node:module";
import { createPreparedAgentTaskRuntime } from "../../agents/prepared-agent-task.js";
import { resolveStateDir } from "../../config/paths.js";
import { createPluginScopedEngramRuntime } from "../../engram/adapter-registry.js";
import { listRuntimeImageGenerationProviders, generateImage } from "../../image-generation/runtime.js";
import { isGatewayProcess } from "../../infra/gateway-process-context.js";
import { createPluginScopedMemorySpacesRuntime } from "../../memory-spaces/provider.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  createLazyRuntimeMethod,
  createLazyRuntimeMethodBinder,
  createLazyRuntimeModule,
} from "../../shared/lazy-runtime.js";
import { listWebSearchProviders, runWebSearch } from "../../web-search/runtime.js";
import { getCoreRegistrarIdentity } from "../plugin-instance.js";
import { publishPluginRuntimeFactory } from "./published-factory.js";
import { createRuntimeAgent } from "./runtime-agent.js";
import { createRuntimeChannel } from "./runtime-channel.js";
import { createRuntimeConfig } from "./runtime-config.js";
import { createRuntimeEvents } from "./runtime-events.js";
import { createRuntimeLogging } from "./runtime-logging.js";
import { createRuntimeMedia } from "./runtime-media.js";
import { createRuntimeSystem } from "./runtime-system.js";
import { createRuntimeTools } from "./runtime-tools.js";
import type { PluginRuntime } from "./types.js";

function defineCachedValue<T extends object, K extends PropertyKey>(target: T, key: K, create: () => unknown): void {
  let cached: unknown;
  let ready = false;
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() {
      if (!ready) {
        cached = create();
        ready = true;
      }
      return cached;
    },
  });
}

function createRuntimeProcess(): PluginRuntime["process"] {
  return Object.freeze({
    get isGateway() {
      return isGatewayProcess();
    },
  });
}

const loadTtsRuntime = createLazyRuntimeModule(() => import("./runtime-tts.runtime.js"));
const loadMediaUnderstandingRuntime = createLazyRuntimeModule(() => import("./runtime-media-understanding.runtime.js"));
const loadModelAuthRuntime = createLazyRuntimeModule(() => import("./runtime-model-auth.runtime.js"));

function createRuntimeTts(): PluginRuntime["tts"] {
  const bindTtsRuntime = createLazyRuntimeMethodBinder(loadTtsRuntime);
  return {
    textToSpeech: bindTtsRuntime((runtime) => runtime.textToSpeech),
    textToSpeechTelephony: bindTtsRuntime((runtime) => runtime.textToSpeechTelephony),
    listVoices: bindTtsRuntime((runtime) => runtime.listSpeechVoices),
  };
}

function createRuntimeMediaUnderstandingFacade(): PluginRuntime["mediaUnderstanding"] {
  const bindMediaUnderstandingRuntime = createLazyRuntimeMethodBinder(loadMediaUnderstandingRuntime);
  return {
    runFile: bindMediaUnderstandingRuntime((runtime) => runtime.runMediaUnderstandingFile),
    describeImageFile: bindMediaUnderstandingRuntime((runtime) => runtime.describeImageFile),
    describeImageFileWithModel: bindMediaUnderstandingRuntime((runtime) => runtime.describeImageFileWithModel),
    describeVideoFile: bindMediaUnderstandingRuntime((runtime) => runtime.describeVideoFile),
    transcribeAudioFile: bindMediaUnderstandingRuntime((runtime) => runtime.transcribeAudioFile),
  };
}

function createRuntimeModelAuth(): PluginRuntime["modelAuth"] {
  const getApiKeyForModel = createLazyRuntimeMethod(loadModelAuthRuntime, (runtime) => runtime.getApiKeyForModel);
  const resolveApiKeyForProvider = createLazyRuntimeMethod(
    loadModelAuthRuntime,
    (runtime) => runtime.resolveApiKeyForProvider,
  );
  // A plugin picks an account by itself, for a chat model: the pick names its
  // kind (canon/account-routability.ts), so an account kept out of chat is
  // taken only when its provider has no other (the model was named on purpose).
  return {
    getApiKeyForModel: (params) =>
      getApiKeyForModel({
        model: params.model,
        cfg: params.cfg,
        routableFor: "chat",
      }),
    resolveApiKeyForProvider: (params) =>
      resolveApiKeyForProvider({
        provider: params.provider,
        cfg: params.cfg,
        routableFor: "chat",
      }),
  };
}

let cachedVersion: string | null = null;

function resolveVersion(): string {
  if (cachedVersion) {
    return cachedVersion;
  }
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../../../package.json") as { version?: string };
    cachedVersion = pkg.version ?? "unknown";
    return cachedVersion;
  } catch {
    cachedVersion = "unknown";
    return cachedVersion;
  }
}

function createUnavailableSubagentRuntime(): PluginRuntime["subagent"] {
  const unavailable = () => {
    throw new Error("Plugin runtime subagent methods are only available during a gateway request.");
  };
  return {
    run: unavailable,
    spawn: unavailable,
    send: unavailable,
    post: unavailable,
    waitForRun: unavailable,
    getSessionMessages: unavailable,
    getSessionGroup: unavailable,
    getSession: unavailable,
    deleteSession: unavailable,
  };
}

function createUnavailableSessionInputRuntime(): PluginRuntime["sessionInput"] {
  return {
    ensureTarget: async () => {
      throw new Error("Plugin runtime session input is only available while the gateway is running.");
    },
    cancel: async () => {
      throw new Error("Plugin runtime session input is only available while the gateway is running.");
    },
    deliveryStatus: async () => {
      throw new Error("Plugin runtime session input is only available while the gateway is running.");
    },
    deliver: async () => {
      throw new Error("Plugin runtime session input is only available while the gateway is running.");
    },
  };
}

function createUnavailableConnectionsRuntime(): PluginRuntime["connections"] {
  const unavailable = async () => {
    throw new Error("Plugin runtime connections are only available while the gateway is running.");
  };
  return {
    catalogue: unavailable,
    requirements: unavailable,
    start: unavailable,
    status: unavailable,
    disconnect: unavailable,
    prepareUse: unavailable,
    cloudDriveReadiness: unavailable,
    cloudDriveAccessToken: unavailable, // secret-scan-ok -- unavailable function binding
    googleWorkspaceDriveCredentials: unavailable, // secret-scan-ok -- unavailable function binding
    mailboxAccessToken: unavailable, // secret-scan-ok -- unavailable function binding
  };
}

// ── Process-global gateway subagent runtime ─────────────────────────
// The gateway creates a real subagent runtime during startup, but runtime-owned
// plugin registries may be loaded (and cached) before the runtime path runs.
// A process-global holder lets explicitly gateway-bindable runtimes resolve the
// active runtime subagent dynamically without changing the default behavior for
// ordinary plugin runtimes.

const GATEWAY_SUBAGENT_SYMBOL: unique symbol = Symbol.for(
  "player-one.plugin.gatewaySubagentRuntime",
) as unknown as typeof GATEWAY_SUBAGENT_SYMBOL;

type GatewaySubagentState = {
  subagent: PluginRuntime["subagent"] | undefined;
  sessionInput: PluginRuntime["sessionInput"] | undefined;
  connections: PluginRuntime["connections"] | undefined;
  unavailableConnections?: PluginRuntime["connections"];
  gatewayConnectionsFacade?: PluginRuntime["connections"];
};

const gatewaySubagentState = resolveGlobalSingleton<GatewaySubagentState>(GATEWAY_SUBAGENT_SYMBOL, () => ({
  subagent: undefined,
  sessionInput: undefined,
  connections: undefined,
}));

/**
 * Set the process-global gateway subagent runtime.
 * Called during gateway startup so that gateway-bindable plugin runtimes can
 * resolve subagent methods dynamically even when their registry was cached
 * before the runtime finished loading plugins.
 */
export function setGatewaySubagentRuntime(subagent: PluginRuntime["subagent"]): void {
  gatewaySubagentState.subagent = subagent;
}

/**
 * Reset the process-global gateway subagent runtime.
 * Used by tests to avoid leaking runtime state across module reloads.
 */
export function clearGatewaySubagentRuntime(): void {
  gatewaySubagentState.subagent = undefined;
}

export function setGatewaySessionInputRuntime(sessionInput: PluginRuntime["sessionInput"]): void {
  gatewaySubagentState.sessionInput = sessionInput;
}

export function clearGatewaySessionInputRuntime(): void {
  gatewaySubagentState.sessionInput = undefined;
}

export function setGatewayConnectionsRuntime(connections: PluginRuntime["connections"]): void {
  gatewaySubagentState.connections = connections;
}

export function clearGatewayConnectionsRuntime(): void {
  gatewaySubagentState.connections = undefined;
}

/**
 * The runtime's own accessors over the same slots (plugin-migration chunk 23).
 * The late-binding proxies below serve PLUGIN runtimes; a gateway module that
 * used to receive these through a plugin's `api.runtime` reads the slot
 * directly instead -- same state, same one-per-process guarantee -- and a call
 * before runtime startup fails with the same unavailable message the proxies
 * would give.
 */
function requireGatewayRuntime<T>(value: T | undefined, what: string): T {
  if (!value) {
    throw new Error(`Plugin runtime ${what} is only available while the gateway is running.`);
  }
  return value;
}

export function getGatewaySubagentRuntime(): PluginRuntime["subagent"] {
  return requireGatewayRuntime(gatewaySubagentState.subagent, "subagent");
}

export function getGatewaySessionInputRuntime(): PluginRuntime["sessionInput"] {
  return requireGatewayRuntime(gatewaySubagentState.sessionInput, "sessionInput");
}

export function getGatewayConnectionsRuntime(): PluginRuntime["connections"] {
  return requireGatewayRuntime(gatewaySubagentState.connections, "connections");
}

/**
 * Create a late-binding subagent that resolves to:
 * 1. An explicitly provided subagent (from runtimeOptions), OR
 * 2. The process-global runtime subagent whenever one has been registered, OR
 * 3. The unavailable fallback (throws with a clear error message).
 *
 * Late binding is unconditional: inside a gateway process every plugin runtime
 * resolves the live runtime subagent, and outside one the global is never set,
 * so the unavailable error is unchanged. It was originally opt-in per call site
 * (`allowGatewaySubagentBinding`, ed6cdbd01), and every occurrence of #194/#326
 * since was an entry point that had not opted in yet.
 */
function createLateBindingSubagent(explicit?: PluginRuntime["subagent"]): PluginRuntime["subagent"] {
  if (explicit) {
    return explicit;
  }

  const unavailable = createUnavailableSubagentRuntime();
  return new Proxy(unavailable, {
    get(_target, prop, _receiver) {
      const resolved = gatewaySubagentState.subagent ?? unavailable;
      return Reflect.get(resolved, prop, resolved);
    },
  });
}

function createLateBindingSessionInput(explicit?: PluginRuntime["sessionInput"]): PluginRuntime["sessionInput"] {
  if (explicit) {
    return explicit;
  }
  const unavailable = createUnavailableSessionInputRuntime();
  return new Proxy(unavailable, {
    get(_target, prop, _receiver) {
      const resolved = gatewaySubagentState.sessionInput ?? unavailable;
      return Reflect.get(resolved, prop, resolved);
    },
  });
}

function createLateBindingConnections(explicit?: PluginRuntime["connections"]): PluginRuntime["connections"] {
  if (explicit) {
    return explicit;
  }
  gatewaySubagentState.unavailableConnections ??= createUnavailableConnectionsRuntime();
  const unavailable = gatewaySubagentState.unavailableConnections;
  gatewaySubagentState.gatewayConnectionsFacade ??= new Proxy(unavailable, {
    get(_target, prop, _receiver) {
      const resolved = gatewaySubagentState.connections ?? unavailable;
      return Reflect.get(resolved, prop, resolved);
    },
  });
  return gatewaySubagentState.gatewayConnectionsFacade;
}

export type CreatePluginRuntimeOptions = {
  subagent?: PluginRuntime["subagent"];
  sessionInput?: PluginRuntime["sessionInput"];
  connections?: PluginRuntime["connections"];
  /** No-op since the runtime late-binding became the default; kept so existing call sites compile. */
  allowGatewaySubagentBinding?: boolean;
  /** No-op since the runtime late-binding became the default; kept so existing call sites compile. */
  allowGatewaySessionInputBinding?: boolean;
  /** No-op since the runtime late-binding became the default; kept so existing call sites compile. */
  allowGatewayConnectionsBinding?: boolean;
};

export function createPluginRuntime(_options: CreatePluginRuntimeOptions = {}): PluginRuntime {
  const mediaUnderstanding = createRuntimeMediaUnderstandingFacade();
  const subagent = createLateBindingSubagent(_options.subagent);
  const sessionInput = createLateBindingSessionInput(_options.sessionInput);
  const runtime = {
    version: resolveVersion(),
    process: createRuntimeProcess(),
    // The base runtime is the GATEWAY'S OWN (the flip's installer, core
    // services, gateway-internal callers); it carries the core registrar
    // identity, which the trusted gates accept. Per-plugin runtimes are
    // proxies over this one that OVERRIDE engram/memorySpaces with the
    // plugin's identity (registry.ts), so third-party plugins still refuse.
    engram: createPluginScopedEngramRuntime(getCoreRegistrarIdentity()),
    memorySpaces: createPluginScopedMemorySpacesRuntime(getCoreRegistrarIdentity()),
    config: createRuntimeConfig(),
    agent: createRuntimeAgent(),
    subagent,
    sessionInput,
    preparedAgentTask: createPreparedAgentTaskRuntime({ subagent, sessionInput }),
    connections: createLateBindingConnections(_options.connections),
    system: createRuntimeSystem(),
    media: createRuntimeMedia(),
    imageGeneration: {
      generate: generateImage,
      listProviders: listRuntimeImageGenerationProviders,
    },
    webSearch: {
      listProviders: listWebSearchProviders,
      search: runWebSearch,
    },
    tools: createRuntimeTools(),
    channel: createRuntimeChannel(),
    events: createRuntimeEvents(),
    logging: createRuntimeLogging(),
    state: { resolveStateDir },
  } satisfies Omit<PluginRuntime, "tts" | "mediaUnderstanding" | "stt" | "modelAuth"> &
    Partial<Pick<PluginRuntime, "tts" | "mediaUnderstanding" | "stt" | "modelAuth">>;

  defineCachedValue(runtime, "tts", createRuntimeTts);
  defineCachedValue(runtime, "mediaUnderstanding", () => mediaUnderstanding);
  defineCachedValue(runtime, "stt", () => ({
    transcribeAudioFile: mediaUnderstanding.transcribeAudioFile,
  }));
  defineCachedValue(runtime, "modelAuth", createRuntimeModelAuth);

  return runtime as PluginRuntime;
}

export type { PluginRuntime } from "./types.js";

// The plugin loader takes this copy's factory rather than loading the module
// through jiti, which from source transpiled this whole graph on a plugin's
// first touch of `api.runtime` (#874). See published-factory.ts.
publishPluginRuntimeFactory(createPluginRuntime);
