/**
 * Who started a voice call, as the gateway door that started it judges its client (T-inside-rule, item 23). Read
 * from the authenticated connection, never from the request: an Arc app is `api`; the operator's own connection, one
 * that holds the admin scope (the operator's paired browsers and devices), is `operator`; any other client is `api`.
 */

import { type AppMarkedClient, isAppClient } from "../apps/permissions/index.js";
import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import type { MessageOrigin } from "../sessions/message-origin.js";

type StartingClient = NonNullable<AppMarkedClient> & { connect?: { scopes?: readonly string[] } };

/** Pure. The origin a call this client starts records (`VoiceSessionRecord.startedByOrigin`). */
export function voiceCallStarterOrigin(client: StartingClient | null | undefined): MessageOrigin {
  if (!client || isAppClient(client)) {
    return "api";
  }
  const scopes = Array.isArray(client.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE) ? "operator" : "api";
}
