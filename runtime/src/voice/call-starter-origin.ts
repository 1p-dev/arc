/**
 * Who started a voice call, as the gateway door that started it judges its client (T-inside-rule, item 23). Read
 * from the authenticated connection, never from the request: `operator` when the connection carries owner authority
 * by the one rule (`agents/session-owner-authority.ts`, `connectionCarriesOwnerAuthority`), else `api`. That is the
 * operator's own connection with the admin scope (their paired browsers and devices), and one of this installation's
 * apps that a device with owner authority opened (`apps/permissions`, `appSenderFields`, from `appActsAsOwner`): an
 * app is the operator, as their own page is (Frank, 24 Nov 2026, 23:02-23:03; A-1125-15). Any other client, an app a
 * device without owner authority opened among them, is `api`.
 */

import { connectionCarriesOwnerAuthority } from "../agents/session-owner-authority.js";
import { type AppMarkedClient, appSenderFields } from "../apps/permissions/index.js";
import { type PlatformCallerMarkedClient, platformCallerSenderFields } from "../gateway/platform-caller.js";
import type { MessageOrigin } from "../sessions/message-origin.js";

type StartingClient = NonNullable<AppMarkedClient> &
  NonNullable<PlatformCallerMarkedClient> & { connect?: { scopes?: readonly string[] } };

/** Pure. The origin a call this client starts records (`VoiceSessionRecord.startedByOrigin`). */
export function voiceCallStarterOrigin(client: StartingClient | null | undefined): MessageOrigin {
  if (!client) {
    return "api";
  }
  const scopes = Array.isArray(client.connect?.scopes) ? client.connect.scopes : [];
  return connectionCarriesOwnerAuthority({
    scopes,
    ...appSenderFields(client).ownerConnection,
    ...platformCallerSenderFields(client).ownerConnection,
  })
    ? "operator"
    : "api";
}
