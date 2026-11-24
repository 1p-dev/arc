/**
 * What an app's message carries so that no turn it starts acts as the owner, unless the app does (`appActsAsOwner`,
 * `access.ts`). One helper for every door that starts a turn, so the owner resolver, the reply pipeline's message
 * context, the command check and the runner's steer rule all derive from that one answer.
 */

import type { InputProvenance } from "../../sessions/input-provenance.js";
import { appActsAsOwner } from "./access.js";
import { appConnectionOf, type AppMarkedClient } from "./identity.js";

/** The channel an Arc app's own message is filed under: not the person's web chat, and never the owner's. */
export const ARC_APP_SOURCE_CHANNEL = "arc-app";

/**
 * The origin every turn an Arc app starts carries (`sessions/message-origin.ts`): `api`, an app on this instance that
 * is not the operator, which is outside. The runtime stamps it from the connection's server-side mark
 * (`client.internal.app`), never from anything the app sends, on every door an app can start a turn by: `agent`,
 * `chat.send` and a row `chat.appendMessage` queues. So it is the turn's origin wherever the turn goes next, and a
 * turn an app starts never reaches a coding harness or the paired computer (Frank, 24 Nov 2026: Arc apps are outside).
 */
export const ARC_APP_TURN_ORIGIN = "api" as const;

/**
 * The provenance every message an app sends carries: an external user's, filed under the app's own channel, with the
 * app's outside origin stamped. A row an app queues (`chat.appendMessage` with `startTurn`) runs later on the
 * runtime's synthetic client, where the app's mark is gone, so the row itself says whose it is: an external user's,
 * which the session owner resolver never lends the session's stamp (`agents/session-owner-authority.ts`), and an
 * outside origin, which no later hop rewrites.
 */
export const ARC_APP_INPUT_PROVENANCE = {
  kind: "external_user",
  sourceChannel: ARC_APP_SOURCE_CHANNEL,
  origin: ARC_APP_TURN_ORIGIN,
} as const;

export type AppSenderFields = {
  /** Spread into the session owner resolver's connection: `fromApp` comes before the session's stamp. */
  ownerConnection: { fromApp?: true };
  /**
   * Spread last into the reply pipeline's message context (`auto-reply/templating.ts`): never a command, never the
   * session's stamp, and `SenderIsApp`, which the command check (`auto-reply/command-auth.ts`) and the runner's steer
   * rule (`auto-reply/reply/agent-runner.ts`) read.
   */
  messageContext: { CommandAuthorized?: false; SessionOwnerAuthority?: undefined; SenderIsApp?: true };
  /** Spread into a row queued for a later turn, which runs where the connection's mark is gone. */
  queuedInput: { inputProvenance?: typeof ARC_APP_INPUT_PROVENANCE };
  /**
   * The provenance a turn the app starts now runs with (`agent`, `chat.send`), in place of any default: the app's
   * channel and its outside origin. Undefined for anyone else's connection.
   */
  turnProvenance: InputProvenance | undefined;
  /**
   * Whether the request's text may be read as a command or an inline directive (`/model`, `/reset`, `/think`): never
   * an app's, on any send path, so an app cannot switch a chat's model or settings by text when `sessions.patch` (admin
   * scope) and the billing consent are what decide it everywhere else.
   */
  textMayCommand: boolean;
};

/**
 * Whether a turn's declared provenance lets its text be a command. A row an app queued (`chat.appendMessage` with
 * `startTurn`) runs later on the runtime's own client, where the app's mark is gone, so its provenance is what still
 * says it was an app's: such a turn's text is never a command or an inline directive.
 */
export function appProvenanceMayCommand(provenance: unknown): boolean {
  const value = provenance as { kind?: unknown; sourceChannel?: unknown } | null | undefined;
  return !(value?.kind === ARC_APP_INPUT_PROVENANCE.kind && value.sourceChannel === ARC_APP_SOURCE_CHANNEL);
}

/** Empty for anyone else's connection and for an app that acts as the owner. */
export function appSenderFields(client: AppMarkedClient): AppSenderFields {
  const app = appConnectionOf(client);
  if (!app || appActsAsOwner(app)) {
    return { ownerConnection: {}, messageContext: {}, queuedInput: {}, turnProvenance: undefined, textMayCommand: true };
  }
  return {
    ownerConnection: { fromApp: true },
    messageContext: { CommandAuthorized: false, SessionOwnerAuthority: undefined, SenderIsApp: true },
    queuedInput: { inputProvenance: ARC_APP_INPUT_PROVENANCE },
    turnProvenance: { ...ARC_APP_INPUT_PROVENANCE },
    textMayCommand: false,
  };
}
