import { createDedupeCache, resolveGlobalDedupeCache } from "../infra/dedupe.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  coreButtonPressHandlers,
  coreInteractiveHandlers,
  interactiveNamespaceOf,
  isInteractivePressDispatchChannel,
  toInteractiveRegistryKey as toRegistryKey,
  type RegisteredCoreButtonPressHandler,
  type RegisteredInteractiveHandler,
} from "./interactive-core.js";
import {
  dispatchCoreButtonPressHandler,
  dispatchDiscordInteractiveHandler,
  dispatchSlackInteractiveHandler,
  dispatchTelegramInteractiveHandler,
  toDiscordCoreButtonPress,
  toSlackCoreButtonPress,
  toTelegramCoreButtonPress,
  type DiscordInteractiveDispatchContext,
  type SlackInteractiveDispatchContext,
  type TelegramInteractiveDispatchContext,
} from "./interactive-dispatch-adapters.js";
import type {
  CoreButtonPress,
  CoreButtonPressHandlerRegistration,
  CoreButtonPressHandlerResult,
  PluginInteractiveDiscordHandlerContext,
  PluginInteractiveDiscordHandlerRegistration,
  PluginInteractiveHandlerRegistration,
  PluginInteractiveSlackHandlerContext,
  PluginInteractiveSlackHandlerRegistration,
  PluginInteractiveTelegramHandlerRegistration,
  PluginInteractiveTelegramHandlerContext,
} from "./types.js";

export { hasCoreInteractiveHandler } from "./interactive-core.js";
export type { CoreButtonPress, CoreButtonPressHandlerRegistration, CoreButtonPressHandlerResult };

type InteractiveRegistrationResult = {
  ok: boolean;
  error?: string;
};

type InteractiveDispatchResult =
  | { matched: false; handled: false; duplicate: false }
  | { matched: true; handled: boolean; duplicate: boolean };

type InteractiveState = {
  interactiveHandlers: Map<string, RegisteredInteractiveHandler>;
  callbackDedupe: ReturnType<typeof createDedupeCache>;
};

const PLUGIN_INTERACTIVE_STATE_KEY = Symbol.for("player-one.pluginInteractiveState");

const state = resolveGlobalSingleton<InteractiveState>(PLUGIN_INTERACTIVE_STATE_KEY, () => ({
  interactiveHandlers: new Map<string, RegisteredInteractiveHandler>(),
  callbackDedupe: resolveGlobalDedupeCache(Symbol.for("player-one.pluginInteractiveCallbackDedupe"), {
    ttlMs: 5 * 60_000,
    maxSize: 4096,
  }),
}));

const interactiveHandlers = state.interactiveHandlers;
const callbackDedupe = state.callbackDedupe;

function normalizeNamespace(namespace: string): string {
  return namespace.trim();
}

function validateNamespace(namespace: string): string | null {
  if (!namespace.trim()) {
    return "Interactive handler namespace cannot be empty";
  }
  if (!/^[A-Za-z0-9._-]+$/.test(namespace.trim())) {
    return "Interactive handler namespace must contain only letters, numbers, dots, underscores, and hyphens";
  }
  return null;
}

type NamespaceMatch =
  | { kind: "channel"; registration: RegisteredInteractiveHandler; namespace: string; payload: string }
  | { kind: "button-press"; registration: RegisteredCoreButtonPressHandler; namespace: string; payload: string };

function resolveNamespaceMatch(channel: string, data: string): NamespaceMatch | null {
  const trimmedData = data.trim();
  if (!trimmedData) {
    return null;
  }

  const separatorIndex = trimmedData.indexOf(":");
  const namespace = interactiveNamespaceOf(trimmedData);
  const payload = separatorIndex >= 0 ? trimmedData.slice(separatorIndex + 1) : "";
  const key = toRegistryKey(channel, namespace);

  const coreChannelHandler = coreInteractiveHandlers.get(key);
  if (coreChannelHandler) {
    return { kind: "channel", registration: coreChannelHandler, namespace, payload };
  }

  if (isInteractivePressDispatchChannel(channel)) {
    const coreButtonHandler = coreButtonPressHandlers.get(namespace);
    if (coreButtonHandler) {
      return { kind: "button-press", registration: coreButtonHandler, namespace, payload };
    }
  }

  const pluginHandler = interactiveHandlers.get(key);
  if (pluginHandler) {
    return { kind: "channel", registration: pluginHandler, namespace, payload };
  }

  return null;
}

export function registerPluginInteractiveHandler(
  pluginId: string,
  registration: PluginInteractiveHandlerRegistration,
  opts?: { pluginName?: string; pluginRoot?: string },
): InteractiveRegistrationResult {
  const namespace = normalizeNamespace(registration.namespace);
  const validationError = validateNamespace(namespace);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  const key = toRegistryKey(registration.channel, namespace);
  if (
    coreInteractiveHandlers.has(key) ||
    (isInteractivePressDispatchChannel(registration.channel) && coreButtonPressHandlers.has(namespace))
  ) {
    return { ok: false, error: `Interactive handler namespace "${namespace}" is the runtime's own` };
  }
  const existing = interactiveHandlers.get(key);
  if (existing) {
    return {
      ok: false,
      error: `Interactive handler namespace "${namespace}" already registered by plugin "${existing.pluginId}"`,
    };
  }
  interactiveHandlers.set(key, toRegisteredHandler(pluginId, registration, namespace, opts));
  return { ok: true };
}

function toRegisteredHandler(
  pluginId: string,
  registration: PluginInteractiveHandlerRegistration,
  namespace: string,
  opts?: { pluginName?: string; pluginRoot?: string },
): RegisteredInteractiveHandler {
  const owner = { namespace, pluginId, pluginName: opts?.pluginName, pluginRoot: opts?.pluginRoot };
  if (registration.channel === "telegram") {
    return { ...registration, ...owner, channel: "telegram" };
  }
  if (registration.channel === "slack") {
    return { ...registration, ...owner, channel: "slack" };
  }
  return { ...registration, ...owner, channel: "discord" };
}

/**
 * Register a namespace the runtime itself owns, from runtime code that has no
 * plugin api. It survives the plugin table being cleared on a plugin build,
 * and a repeat (the loader's second module graph, a test's fresh setup)
 * replaces the earlier registration.
 */
export function registerCoreInteractiveHandler(
  ownerId: string,
  registration: PluginInteractiveHandlerRegistration,
): InteractiveRegistrationResult {
  const namespace = normalizeNamespace(registration.namespace);
  const validationError = validateNamespace(namespace);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  coreInteractiveHandlers.set(
    toRegistryKey(registration.channel, namespace),
    toRegisteredHandler(ownerId, registration, namespace),
  );
  return { ok: true };
}

/**
 * Register a channel-agnostic button-press namespace the runtime itself owns.
 * Every channel that routes interactive button presses through this dispatcher
 * delivers normalized presses to the handler without per-channel registration.
 * Survives plugin table clears, and a repeat replaces the earlier registration.
 */
export function registerCoreButtonPressHandler(
  ownerId: string,
  registration: CoreButtonPressHandlerRegistration,
): InteractiveRegistrationResult {
  const namespace = normalizeNamespace(registration.namespace);
  const validationError = validateNamespace(namespace);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  coreButtonPressHandlers.set(namespace, {
    ...registration,
    namespace,
    ownerId,
  });
  return { ok: true };
}

export function clearCoreInteractiveHandlersForTests(): void {
  coreInteractiveHandlers.clear();
  coreButtonPressHandlers.clear();
}

/**
 * Whether a press carrying this value goes to a registered handler. Telegram
 * asks before answering the press, so that a handler can answer it itself,
 * with a notice.
 */
export function hasPluginInteractiveHandler(channel: string, data: string): boolean {
  return resolveNamespaceMatch(channel, data) !== null;
}

export function clearPluginInteractiveHandlers(): void {
  interactiveHandlers.clear();
  callbackDedupe.clear();
}

export function clearPluginInteractiveHandlersForPlugin(pluginId: string): void {
  for (const [key, value] of interactiveHandlers.entries()) {
    if (value.pluginId === pluginId) {
      interactiveHandlers.delete(key);
    }
  }
}

export async function dispatchPluginInteractiveHandler(params: {
  channel: "telegram";
  data: string;
  callbackId: string;
  ctx: TelegramInteractiveDispatchContext;
  respond: PluginInteractiveTelegramHandlerContext["respond"];
  onMatched?: () => Promise<void> | void;
}): Promise<InteractiveDispatchResult>;
export async function dispatchPluginInteractiveHandler(params: {
  channel: "discord";
  data: string;
  interactionId: string;
  ctx: DiscordInteractiveDispatchContext;
  respond: PluginInteractiveDiscordHandlerContext["respond"];
  onMatched?: () => Promise<void> | void;
}): Promise<InteractiveDispatchResult>;
export async function dispatchPluginInteractiveHandler(params: {
  channel: "slack";
  data: string;
  interactionId: string;
  ctx: SlackInteractiveDispatchContext;
  respond: PluginInteractiveSlackHandlerContext["respond"];
  onMatched?: () => Promise<void> | void;
}): Promise<InteractiveDispatchResult>;
export async function dispatchPluginInteractiveHandler(params: {
  channel: "telegram" | "discord" | "slack";
  data: string;
  callbackId?: string;
  interactionId?: string;
  ctx: TelegramInteractiveDispatchContext | DiscordInteractiveDispatchContext | SlackInteractiveDispatchContext;
  respond:
    | PluginInteractiveTelegramHandlerContext["respond"]
    | PluginInteractiveDiscordHandlerContext["respond"]
    | PluginInteractiveSlackHandlerContext["respond"];
  onMatched?: () => Promise<void> | void;
}): Promise<InteractiveDispatchResult> {
  const match = resolveNamespaceMatch(params.channel, params.data);
  if (!match) {
    return { matched: false, handled: false, duplicate: false };
  }

  const dedupeKey = params.channel === "telegram" ? params.callbackId?.trim() : params.interactionId?.trim();
  if (dedupeKey && callbackDedupe.peek(dedupeKey)) {
    return { matched: true, handled: true, duplicate: true };
  }

  await params.onMatched?.();

  let result:
    | ReturnType<CoreButtonPressHandlerRegistration["handler"]>
    | ReturnType<PluginInteractiveTelegramHandlerRegistration["handler"]>
    | ReturnType<PluginInteractiveDiscordHandlerRegistration["handler"]>
    | ReturnType<PluginInteractiveSlackHandlerRegistration["handler"]>;
  if (match.kind === "button-press") {
    const press =
      params.channel === "telegram"
        ? toTelegramCoreButtonPress({
            data: params.data,
            namespace: match.namespace,
            payload: match.payload,
            ctx: params.ctx as TelegramInteractiveDispatchContext,
            respond: params.respond as PluginInteractiveTelegramHandlerContext["respond"],
          })
        : params.channel === "discord"
          ? toDiscordCoreButtonPress({
              data: params.data,
              namespace: match.namespace,
              payload: match.payload,
              ctx: params.ctx as DiscordInteractiveDispatchContext,
              respond: params.respond as PluginInteractiveDiscordHandlerContext["respond"],
            })
          : toSlackCoreButtonPress({
              data: params.data,
              namespace: match.namespace,
              payload: match.payload,
              ctx: params.ctx as SlackInteractiveDispatchContext,
              respond: params.respond as PluginInteractiveSlackHandlerContext["respond"],
            });
    result = dispatchCoreButtonPressHandler({
      registration: match.registration,
      press,
    });
  } else if (params.channel === "telegram") {
    result = dispatchTelegramInteractiveHandler({
      registration: match.registration as RegisteredInteractiveHandler & PluginInteractiveTelegramHandlerRegistration,
      data: params.data,
      namespace: match.namespace,
      payload: match.payload,
      ctx: params.ctx as TelegramInteractiveDispatchContext,
      respond: params.respond as PluginInteractiveTelegramHandlerContext["respond"],
    });
  } else if (params.channel === "discord") {
    result = dispatchDiscordInteractiveHandler({
      registration: match.registration as RegisteredInteractiveHandler & PluginInteractiveDiscordHandlerRegistration,
      data: params.data,
      namespace: match.namespace,
      payload: match.payload,
      ctx: params.ctx as DiscordInteractiveDispatchContext,
      respond: params.respond as PluginInteractiveDiscordHandlerContext["respond"],
    });
  } else {
    result = dispatchSlackInteractiveHandler({
      registration: match.registration as RegisteredInteractiveHandler & PluginInteractiveSlackHandlerRegistration,
      data: params.data,
      namespace: match.namespace,
      payload: match.payload,
      ctx: params.ctx as SlackInteractiveDispatchContext,
      respond: params.respond as PluginInteractiveSlackHandlerContext["respond"],
    });
  }
  const resolved = await result;
  if (dedupeKey) {
    callbackDedupe.check(dedupeKey);
  }

  return {
    matched: true,
    handled: resolved?.handled ?? true,
    duplicate: false,
  };
}
