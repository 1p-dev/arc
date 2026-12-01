/**
 * The interactive namespaces the runtime itself owns: the operator channel's
 * question buttons (`opr`) and an exec approval's Once, Always and No (`exa`).
 *
 * The core registrar installs once per process while every activating plugin
 * build clears the plugin table, so these live in a table of their own, and no
 * plugin can take their namespace. It sits apart from `interactive.ts`, whose
 * dispatch reaches the conversation-binding stack, so that a channel drawing a
 * button can ask whose it is without loading that.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { CoreButtonPressHandlerRegistration, PluginInteractiveHandlerRegistration } from "./types.js";

export type RegisteredInteractiveHandler = PluginInteractiveHandlerRegistration & {
  pluginId: string;
  pluginName?: string;
  pluginRoot?: string;
};

export type RegisteredCoreButtonPressHandler = CoreButtonPressHandlerRegistration & {
  ownerId: string;
};

export const coreInteractiveHandlers = resolveGlobalSingleton<Map<string, RegisteredInteractiveHandler>>(
  Symbol.for("player-one.coreInteractiveHandlers"),
  () => new Map<string, RegisteredInteractiveHandler>(),
);

/**
 * Channel-agnostic runtime button-press handlers, keyed by trimmed namespace.
 * Every channel that dispatches interactive button presses resolves into this
 * table automatically without per-channel registration in notification code.
 */
export const coreButtonPressHandlers = resolveGlobalSingleton<Map<string, RegisteredCoreButtonPressHandler>>(
  Symbol.for("player-one.coreButtonPressHandlers"),
  () => new Map<string, RegisteredCoreButtonPressHandler>(),
);

/**
 * Channels whose interactive button presses are routed through
 * `dispatchPluginInteractiveHandler`. Core button-press namespaces only match
 * on these channels so channels without an interactive press dispatcher (e.g.
 * WhatsApp) continue to report `false` from `hasCoreInteractiveHandler` /
 * `hasPluginInteractiveHandler`.
 */
export const interactivePressDispatchChannels = resolveGlobalSingleton<Set<string>>(
  Symbol.for("player-one.interactivePressDispatchChannels"),
  () => new Set<string>(["telegram", "discord", "slack"]),
);

export function isInteractivePressDispatchChannel(channel: string): boolean {
  return interactivePressDispatchChannels.has(channel.trim().toLowerCase());
}

export function toInteractiveRegistryKey(channel: string, namespace: string): string {
  return `${channel.trim().toLowerCase()}:${namespace.trim()}`;
}

/** A pressed value's namespace: what comes before its first colon. */
export function interactiveNamespaceOf(data: string): string {
  const trimmed = data.trim();
  const separatorIndex = trimmed.indexOf(":");
  return separatorIndex >= 0 ? trimmed.slice(0, separatorIndex) : trimmed;
}

/**
 * Whether a press carrying this value goes to a namespace the runtime owns.
 * Discord asks when it draws a button: such a button carries its value as its
 * own id, so the press reaches the runtime's handler, which checks who
 * pressed, however long after the send and across a restart.
 */
export function hasCoreInteractiveHandler(channel: string, data: string): boolean {
  const namespace = interactiveNamespaceOf(data);
  if (!namespace) {
    return false;
  }
  return (
    (isInteractivePressDispatchChannel(channel) && coreButtonPressHandlers.has(namespace)) ||
    coreInteractiveHandlers.has(toInteractiveRegistryKey(channel, namespace))
  );
}
