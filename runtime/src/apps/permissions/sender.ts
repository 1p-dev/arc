/**
 * What an app's message carries. One helper for every door that starts a turn (`agent`, `chat.send`, a row
 * `chat.appendMessage` queues, a flow run), so the owner resolver, the reply pipeline's message context, the command
 * check, the runner's steer rule and the turn's origin all derive from one answer: whether the app acts as the owner
 * (`appActsAsOwner`, `access.ts`). This installation's own apps do (Frank, 24 Nov 2026, 23:02-23:03): their turns are
 * the operator's, inside, exactly as the operator's own UI connection's are. An app that does not (none today; a
 * downloaded app later) gets none of that, and its turns are outside.
 *
 * Either way the runtime stamps the turn from the connection's server-side mark (`client.internal.app`), never from
 * anything the app sends: an app may not state its own provenance (`param-rules.ts`).
 */
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { ARC_APP_SOURCE_CHANNEL } from "../../sessions/remote-author.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appActsAsOwner } from "./access.js";
import { appCallerKey, appConnectionOf, type AppMarkedClient } from "./identity.js";

/** The channel an Arc app's own message is filed under: not the person's web chat, and never the owner's. */
export { ARC_APP_SOURCE_CHANNEL };

/**
 * The origin every turn an Arc app starts carries (`sessions/message-origin.ts`), stamped by the runtime from the
 * connection's mark on every door an app can start a turn by. So it is the turn's origin wherever the turn goes next:
 * `operator`, inside, for an app that acts as the owner; `api`, outside, for one that does not.
 */
export function appTurnOrigin(app: AppConnectionMark): "operator" | "api" {
  return appActsAsOwner(app) ? "operator" : "api";
}

/**
 * The provenance every message an app sends carries: an external user's, filed under the app's own channel, with the
 * app's origin stamped. A row an app queues (`chat.appendMessage` with `startTurn`) runs later on the runtime's
 * synthetic client, where the app's mark is gone, so the row itself says whose it is, and its origin, which no later
 * hop rewrites.
 */
export function appInputProvenance(app: AppConnectionMark) {
  return { kind: "external_user", sourceChannel: ARC_APP_SOURCE_CHANNEL, origin: appTurnOrigin(app) } as const;
}

export type AppSenderFields = {
  /**
   * Spread into the session owner resolver's connection: `ownerApp` makes the connection carry owner authority, as the
   * operator's UI connection does; `fromApp` comes before the session's stamp and refuses it.
   */
  ownerConnection: { fromApp?: true; ownerApp?: true };
  /**
   * Spread last into the reply pipeline's message context (`auto-reply/templating.ts`): never a command, never the
   * session's stamp, and `SenderIsApp`, which the command check (`auto-reply/command-auth.ts`) and the runner's steer
   * rule (`auto-reply/reply/agent-runner.ts`) read.
   */
  messageContext: { CommandAuthorized?: false; SessionOwnerAuthority?: undefined; SenderIsApp?: true };
  /** Spread into a row queued for a later turn, which runs where the connection's mark is gone. */
  queuedInput: { inputProvenance?: ReturnType<typeof appInputProvenance> };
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
 * says whose it was: an app that acts as the owner stamped it `operator`, and its text may command as the operator's
 * does; any other app's row never may.
 */
export function appProvenanceMayCommand(provenance: unknown): boolean {
  const value = provenance as { kind?: unknown; sourceChannel?: unknown; origin?: unknown } | null | undefined;
  return !(
    value?.kind === "external_user" &&
    value.sourceChannel === ARC_APP_SOURCE_CHANNEL &&
    value.origin !== "operator"
  );
}

/**
 * Whether a queued row's stated provenance is the one an app that acts as the owner stamps (`appInputProvenance`): the
 * row's turn is then the operator's, as the app's message sent live is. The gateway writes it from the connection.
 */
export function isOwnerAppProvenance(provenance: InputProvenance | undefined): boolean {
  return (
    provenance?.kind === "external_user" &&
    provenance.sourceChannel === ARC_APP_SOURCE_CHANNEL &&
    provenance.origin === "operator"
  );
}

/** Empty for anyone else's connection. */
export function appSenderFields(client: AppMarkedClient): AppSenderFields {
  const app = appConnectionOf(client);
  if (!app) {
    return {
      ownerConnection: {},
      messageContext: {},
      queuedInput: {},
      turnProvenance: undefined,
      textMayCommand: true,
    };
  }
  if (appActsAsOwner(app)) {
    // The operator talking, as through their own UI: the connection carries owner authority, the message context is
    // the operator's, and the turn and any row it queues carry the operator's origin.
    return {
      ownerConnection: { ownerApp: true },
      messageContext: {},
      queuedInput: { inputProvenance: appInputProvenance(app) },
      turnProvenance: { ...appInputProvenance(app) },
      textMayCommand: true,
    };
  }
  return {
    ownerConnection: { fromApp: true },
    messageContext: { CommandAuthorized: false, SessionOwnerAuthority: undefined, SenderIsApp: true },
    queuedInput: { inputProvenance: appInputProvenance(app) },
    turnProvenance: { ...appInputProvenance(app) },
    textMayCommand: false,
  };
}

/** Whether a turn this connection starts is outside: an app that does not act as the owner (`appTurnOrigin`). */
export function appTurnIsOutside(client: AppMarkedClient): boolean {
  const app = appConnectionOf(client);
  return app !== undefined && appTurnOrigin(app) !== "operator";
}

/**
 * Whether a reply-pipeline message context carries the outside-app mark (`SenderIsApp`, set by `appSenderFields`
 * only for an app that does not act as the owner).
 */
export function appMessageIsOutside(ctx: { SenderIsApp?: boolean } | null | undefined): boolean {
  return ctx?.SenderIsApp === true;
}

/**
 * Who answered an operator request an app answered or cancelled (`operator.respondToRequest`, `cancelRequest`): the
 * operator, from that app. The request records it as `via` the app's own channel and `from` the app's key and title
 * (the title its credential was minted with, `AppConnectionMark.title`), so the asking agent and the Alerts history
 * both say which app it came from (Frank, 23 Nov 2026, 21:41: "an answer from the org map app is Frank's own answer,
 * marked 'from the org app'"). Undefined for any other connection. The runtime marks it from the connection's
 * server-side mark, never from what the app sends.
 */
export function appAnswerer(
  client: AppMarkedClient,
): { via: typeof ARC_APP_SOURCE_CHANNEL; from: { senderId: string; displayName: string } } | undefined {
  const app = appConnectionOf(client);
  const senderId = appCallerKey(client);
  if (!app || !senderId) {
    return undefined;
  }
  const title = app.title?.trim();
  return { via: ARC_APP_SOURCE_CHANNEL, from: { senderId, displayName: title || app.name } };
}

/**
 * Who resolved an approval an app resolved (`exec.approval.resolve`, `permission.request.resolve`): the app by its
 * title, marked as an Arc app, so the approval's record says which app it came from (Arc lead, 25 Nov 2026, 11:33:
 * "every answer and approval is marked with the app it came from"). Undefined for any other connection.
 */
export function appResolverName(client: AppMarkedClient): string | undefined {
  const answerer = appAnswerer(client);
  return answerer ? `${answerer.from.displayName} (Arc app)` : undefined;
}
