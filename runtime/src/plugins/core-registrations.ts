/**
 * Hooks the runtime registers ITSELF, without a plugin api.
 *
 * Plugin-migration chunk 22. The three prompt hooks -- the `before_prompt_build`
 * builder, the `agent:bootstrap` file filter and the assistant-image
 * `llm_output` / `before_message_write` pair -- are runtime modules now, and
 * the runtime has no plugin record to hang them on. This module is the
 * registry they register onto and the recorder that turns their installers
 * into hook registrations: `on` collects typed registrations into
 * `coreTypedHooks()`, which the global hook runner appends AFTER every
 * plugin's typed hooks before its priority sort (so within one priority the
 * plugins' order holds exactly and each core hook runs where its
 * plugin-registered copy used to); `registerHook` collects legacy internal
 * hooks, registered through the same `registerInternalHook` the plugin path
 * used, under the same `hooks.internal.enabled` gate.
 *
 * REGISTRY INVERSION, on purpose. This module names no installer: the hook
 * runner sits on every plugin-sdk seam's graph (loader -> hook-runner-global),
 * and a static import of the prompt builder here would drag its whole cone
 * (jobs, skills, flowdown, knowledge, voice) into every plugin module's
 * budget. The installers register themselves from `agents/prompt/
 * register-core-hooks.ts`, which the agent runner and the bootstrap trigger
 * import for its side effect and which no seam reaches.
 *
 * State is on a slot: the plugin loader's second module graph must find the
 * same registrations, not build a second set. `config` on the recording api
 * is a live getter over the config the runner was last initialised with.
 *
 * What a plugin record gave that this does not: a row in `registry.hooks`
 * for the `hooks` CLI listing. The bootstrap filter no longer appears there.
 */

import { registerInternalHook, unregisterInternalHook, type InternalHookHandler } from "../hooks/internal-hooks.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerPluginCommand } from "./command-registration.js";
import type { PluginHttpRouteRegistration } from "./registry.js";
import type {
  PlayerOnePluginApi,
  PlayerOnePluginCommandDefinition,
  PlayerOnePluginHttpRouteParams,
  PlayerOnePluginToolContext,
  PluginHookRegistration,
} from "./types.js";

/** The plugin id core registrations carry; never a loaded plugin's. */
export const CORE_HOOK_PLUGIN_ID = "player-one-core";

/**
 * Plugin ids whose surface the core registrar TOOK OVER at the flip (chunk
 * 23). One authority: the loader's retired-id refusal keys on it, and the
 * per-plugin claim path treats a binding naming one of these as core-owned
 * (conversation bindings written before the flip carry the old id).
 */
export const CORE_SUCCEEDED_PLUGIN_IDS: ReadonlySet<string> = new Set(["team-orchestration"]);

/** Is this plugin id the core registrar's own, or one it succeeded? */
export function coreOwnsPluginId(pluginId: string): boolean {
  return pluginId === CORE_HOOK_PLUGIN_ID || CORE_SUCCEEDED_PLUGIN_IDS.has(pluginId);
}
export const CORE_HOOK_SOURCE = "core";

export type CoreHookInstaller = (api: PlayerOnePluginApi) => void;

type LegacyRegistration = { events: string[]; handler: InternalHookHandler; name: string };

type CoreRegistrationsState = {
  config: PlayerOnePluginApi["config"] | undefined;
  installers: CoreHookInstaller[];
  /** Commands the runtime registers itself; replayed after every activating
   *  build, because each one clears the process-wide command table. */
  commands: PlayerOnePluginCommandDefinition[];
  /** HTTP routes the runtime registers itself; the plugins-http dispatcher
   *  appends them AFTER the active registry's routes at match time. */
  httpRoutes: PluginHttpRouteRegistration[];
  /** Tool factories the runtime registers itself; resolvePluginTools appends
   *  them AFTER the active registry's tool entries. */
  toolFactories: CoreToolFactory[];
  /** The keys the factories above were registered under, for the repeat rule. */
  toolFactoryKeys: Set<string>;
  /** Services the runtime registers itself, one per id; startPluginServices
   *  appends them AFTER the registry's entries. */
  services: CoreService[];
  typed: PluginHookRegistration[] | null;
  legacy: LegacyRegistration[] | null;
  /** How many installers the cached registrations were built from. */
  builtFrom: number;
  /** What this module handed registerInternalHook, so a pass can re-register exactly once. */
  registeredLegacy: Array<{ event: string; handler: InternalHookHandler }>;
};

const state = resolveGlobalSingleton<CoreRegistrationsState>(
  Symbol.for("player-one.plugins.core-registrations"),
  () => ({
    config: undefined,
    installers: [],
    commands: [],
    httpRoutes: [],
    toolFactories: [],
    toolFactoryKeys: new Set(),
    services: [],
    typed: null,
    legacy: null,
    builtFrom: 0,
    registeredLegacy: [],
  }),
);

function build(): void {
  if (state.typed && state.legacy && state.builtFrom === state.installers.length) {
    return;
  }
  const typed: PluginHookRegistration[] = [];
  const legacy: LegacyRegistration[] = [];
  const logger = createSubsystemLogger("plugins");
  const api = {
    id: CORE_HOOK_PLUGIN_ID,
    name: CORE_HOOK_PLUGIN_ID,
    source: CORE_HOOK_SOURCE,
    get config() {
      return state.config;
    },
    logger,
    on(hookName: string, handler: unknown, opts?: { priority?: number }) {
      typed.push({
        pluginId: CORE_HOOK_PLUGIN_ID,
        hookName,
        handler,
        priority: opts?.priority,
        source: CORE_HOOK_SOURCE,
      } as PluginHookRegistration);
    },
    registerHook(events: string | string[], handler: unknown, opts?: { name?: string }) {
      const list = (Array.isArray(events) ? events : [events]).map((e) => e.trim()).filter(Boolean);
      legacy.push({ events: list, handler: handler as InternalHookHandler, name: opts?.name?.trim() ?? "" });
    },
  } as unknown as PlayerOnePluginApi;
  for (const install of state.installers) {
    install(api);
  }
  state.typed = typed;
  state.legacy = legacy;
  state.builtFrom = state.installers.length;
}

/**
 * Every activation pass (the plugin loader re-initialises the runner per
 * pass, and a real boot runs more than one) leaves exactly ONE registration
 * per legacy hook: what this module registered before is taken out first,
 * whether or not the internal-hook registry still holds it (the runtime's
 * sidecar start clears that registry), then the current handlers go in
 * under the config gate. A repeat is a no-op in effect and never a duplicate
 * -- `registerInternalHook` itself pushes without looking.
 */
function installInternalHooksIfEnabled(): void {
  for (const { event, handler } of state.registeredLegacy) {
    unregisterInternalHook(event, handler);
  }
  state.registeredLegacy = [];
  if (state.config?.hooks?.internal?.enabled !== true) {
    return;
  }
  build();
  for (const { events, handler } of state.legacy!) {
    for (const event of events) {
      registerInternalHook(event, handler);
      state.registeredLegacy.push({ event, handler });
    }
  }
}

/**
 * Is this installer already recorded?
 *
 * BY NAME, not by function identity. The state above is on a slot so that a
 * second module graph finds the same registrations, but identity is per graph:
 * when the plugin loader's jiti evaluates its own copy of
 * `register-core-hooks.ts`, the same three installers arrive as three new
 * functions, an identity check passes them all, and every hook then runs twice.
 * For `before_prompt_build` the runner CONCATENATES the two results, so the
 * final system context and the model-bound tail were each sent twice. Measured
 * on a from-source instance, 2026-09-21: `handlers=2 distinctFns=2`. The name
 * is the same in both graphs, so a second copy is a no-op by construction.
 *
 * An installer with no name falls back to identity: keying those on `""` would
 * drop every anonymous installer after the first, which loses hooks rather
 * than doubling them. `engram/concepts/problems/plugin-double-evaluation.md`.
 */
function hasCoreHookInstaller(install: CoreHookInstaller): boolean {
  return install.name
    ? state.installers.some((existing) => existing.name === install.name)
    : state.installers.includes(install);
}

/**
 * Register installers (each called once with the recording api). Idempotent
 * by name, so a module that registers at import can be imported from more
 * than one place AND evaluated in more than one module graph. Registrations
 * after a build rebuild on the next read; a legacy hook registered after the
 * runner was initialised is installed right here, under the same config gate.
 */
export function registerCoreHookInstallers(installers: readonly CoreHookInstaller[]): void {
  let added = false;
  for (const install of installers) {
    if (hasCoreHookInstaller(install)) {
      continue;
    }
    state.installers.push(install);
    added = true;
  }
  if (!added) {
    return;
  }
  state.typed = null;
  state.legacy = null;
  installInternalHooksIfEnabled();
}

/** The typed hooks the runtime registers itself, in the installers' order. */
export function coreTypedHooks(): PluginHookRegistration[] {
  build();
  return state.typed!;
}

/** The legacy (internal-hook) registrations, for the pins. */
export function coreLegacyHooks(): ReadonlyArray<{ events: string[]; name: string }> {
  build();
  return state.legacy!.map(({ events, name }) => ({ events, name }));
}

/**
 * Record the config the runner was initialised with and register the
 * runtime's legacy internal hooks (`agent:bootstrap`) the way the plugin path
 * did: through `registerInternalHook`, once per hook, and only when the
 * config enables the internal hook system.
 */
export function installCoreInternalHooks(config: PlayerOnePluginApi["config"] | undefined): void {
  if (config) {
    state.config = config;
  }
  installInternalHooksIfEnabled();
}

/** Tests only: forget the installers and the built registrations. */
export function resetCoreRegistrationsForTests(): void {
  state.config = undefined;
  state.installers = [];
  state.typed = null;
  state.legacy = null;
  state.builtFrom = 0;
  state.registeredLegacy = [];
}

/**
 * Commands the runtime registers ITSELF (plugin-migration chunk 23, ruling
 * R1). Same inversion as the hooks above: the definition module registers
 * itself from a runtime-only import, nothing here names it, and the loader
 * replays the list through `installCoreCommands()` after every activating
 * build -- core AFTER the registry entries, so during a migration window a
 * plugin-registered copy of the same name wins exactly as it did before the
 * cutover.
 */
export function registerCoreCommand(command: PlayerOnePluginCommandDefinition): void {
  if (!state.commands.some((existing) => existing.name === command.name)) {
    state.commands.push(command);
  }
  installCoreCommands();
}

export function installCoreCommands(): void {
  for (const command of state.commands) {
    const result = registerPluginCommand(CORE_HOOK_PLUGIN_ID, command);
    if (!result.ok && !result.error?.includes(CORE_HOOK_PLUGIN_ID)) {
      // A plugin-registered copy of the name is still live: it wins, exactly
      // as before the cutover. The replay after ITS retirement installs ours.
      createSubsystemLogger("plugins").debug?.(`core command ${command.name} deferred: ${result.error}`);
    }
  }
}

export function clearCoreCommandsForTest(): void {
  state.commands = [];
}

/**
 * HTTP routes the runtime registers ITSELF (plugin-migration chunk 23, ruling
 * R1). Same inversion as the hooks and commands: the route module registers
 * itself from a runtime-only import, nothing here names it, and the
 * plugins-http dispatcher appends `coreHttpRoutes()` AFTER the active
 * registry's routes at match time -- so during a migration window a
 * plugin-registered route on the same path wins exactly as it did before its
 * cutover. Routes live per-generation on the registry; the core list lives
 * here precisely because it must survive every rebuild without replay.
 */
export function registerCoreHttpRoute(route: PlayerOnePluginHttpRouteParams): void {
  if (state.httpRoutes.some((existing) => existing.path === route.path)) {
    return;
  }
  state.httpRoutes.push({
    pluginId: CORE_HOOK_PLUGIN_ID,
    source: CORE_HOOK_SOURCE,
    path: route.path,
    handler: route.handler,
    auth: route.auth,
    match: route.match ?? "exact",
  });
}

export function coreHttpRoutes(): PluginHttpRouteRegistration[] {
  return state.httpRoutes;
}

export function clearCoreHttpRoutesForTest(): void {
  state.httpRoutes = [];
}

/**
 * What a core tool factory yields, as far as the registration can hold it to:
 * a name, and an `execute` that takes the call id and then the params, which
 * is how the runner calls every tool. Typed `any`, a tool whose `execute` took
 * `(params)` alone compiled, and in a real run read the call id as its params
 * (the connections tool, 2026-09-21). Deliberately not `AnyAgentTool`: the
 * core tools declare plain JSON-schema parameters and results without
 * `details`, which that type refuses for reasons that are not this one.
 */
export type CoreTool = {
  name: string;
  // oxlint-disable-next-line typescript/no-explicit-any -- each tool narrows its own params
  execute: (toolCallId: string, params: any, ...rest: any[]) => unknown;
};

export type CoreToolFactory = (ctx: PlayerOnePluginToolContext) => CoreTool | CoreTool[] | null | undefined;

export type CoreService = {
  id: string;
  start: (ctx: unknown) => void | Promise<void>;
  stop?: (ctx: unknown) => void | Promise<void>;
};

/**
 * Tool factories the runtime registers ITSELF (plugin-migration chunk 23,
 * ruling R1). The installer records each definition into the tool registry
 * itself (runtime-side probe), so nothing here names the registry's cone.
 *
 * KEYED, because the list is on a process-wide slot and its callers are not:
 * a second module graph evaluating an installer, or a hot re-registration
 * (`tool_update`), would otherwise append a second factory for the same tool,
 * built on every turn and refused as a name conflict, logged, every time
 * (`plugins/tools.ts`). The key is the tool's name where the caller knows it; the
 * FIRST registration under a key holds, as for commands, routes and services,
 * because the first graph is the one the gateway runs. With no key the same
 * function is still one registration, and a different function is a new one.
 * `engram/concepts/problems/plugin-double-evaluation.md`.
 *
 * Answers whether the factory was added.
 */
export function registerCoreToolFactory(factory: CoreToolFactory, key?: string): boolean {
  if (key ? state.toolFactoryKeys.has(key) : state.toolFactories.includes(factory)) {
    return false;
  }
  if (key) {
    state.toolFactoryKeys.add(key);
  }
  state.toolFactories.push(factory);
  return true;
}

export function coreToolFactories(): CoreToolFactory[] {
  return state.toolFactories;
}

/** Whether a core tool factory was registered under this tool name. */
export function isCoreToolFactoryName(name: string): boolean {
  return state.toolFactoryKeys.has(name);
}

export function clearCoreToolFactoriesForTest(): void {
  state.toolFactories = [];
  state.toolFactoryKeys = new Set();
}

/**
 * Services the runtime registers ITSELF (plugin-migration chunk 23, the
 * flip). `startPluginServices` appends `coreServices()` after the registry's
 * entries, the same append-at-read shape as routes and tool factories: the
 * lifecycle (start under the service context, stop in reverse at shutdown)
 * is unchanged, and an activating registry rebuild cannot clear them.
 *
 * ONE PER ID, the first holding, for the reason the tool factories are keyed:
 * a second registration of the same service would start it twice.
 */
export function registerCoreService(service: CoreService): void {
  if (state.services.some((existing) => existing.id === service.id)) {
    return;
  }
  state.services.push(service);
}

export function coreServices(): CoreService[] {
  return state.services;
}

export function clearCoreServicesForTest(): void {
  state.services = [];
}

/**
 * Register installers ahead of everything already recorded. The flip's hook
 * replays go through this: the plugin's typed hooks always ran BEFORE the
 * core trio (the runner appended core hooks after every plugin's), and the
 * comment beside the old session-index registration pinned that order
 * ("appended after these in the runner, so this line keeps its place").
 * Prepending keeps that order whether the trio's side-effect import ran
 * before or after the flip's installer.
 */
export function registerCoreHookInstallersBefore(installers: readonly CoreHookInstaller[]): void {
  let added = false;
  for (const install of [...installers].toReversed()) {
    if (hasCoreHookInstaller(install)) {
      continue;
    }
    state.installers.unshift(install);
    added = true;
  }
  if (!added) {
    return;
  }
  state.typed = null;
  state.legacy = null;
  installInternalHooksIfEnabled();
}
