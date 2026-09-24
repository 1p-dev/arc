import type { IncomingMessage } from "node:http";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { type HttpApiSourceChannel, sanitizeHttpApiAppName } from "../sessions/remote-author.js";
import { hasActiveVoiceCall } from "../voice/sessions.js";
import { getHeader } from "./http-utils.js";

/**
 * The name an app on the API gives itself, as it says, or undefined: the
 * `X-Title` header, else the body's `user`, else the first product token of
 * `User-Agent` (its name, without the `/version`). The first source that leaves
 * a name after cleaning wins; `sessions/remote-author.ts` owns the cleaning and
 * what the name may be used for, which is display and nothing else.
 */
export function resolveHttpApiAppName(params: { req: IncomingMessage; user?: unknown }): string | undefined {
  const userAgentProduct = getHeader(params.req, "user-agent")?.trim().split(/\s+/u)[0]?.split("/")[0];
  for (const candidate of [getHeader(params.req, "x-title"), params.user, userAgentProduct]) {
    const name = sanitizeHttpApiAppName(candidate);
    if (name) {
      return name;
    }
  }
  return undefined;
}

/**
 * Whose words a turn the shared gateway token writes through the
 * OpenAI-compatible endpoints is (#772).
 *
 * An app's, named by the surface it came through, whichever chat the
 * session-key header chose: an API chat of its own or the operator's own chat.
 * Until this such a turn carried no provenance, and the model and the chat read
 * it as the operator typing.
 *
 * ONE EXCEPTION, AND IT IS THE OPERATOR'S OWN VOICE. The voice tunnel
 * (`voice/tunnel.ts`) reaches `/v1/chat/completions` with this same token and
 * the key of the chat the operator started a call in, and those words are the
 * operator's. That is read from the voice registry (`voice/sessions.ts`, written
 * when the operator's `voice.session.start` begins a call), never from anything
 * in the request: a header saying "voice" is something any caller can send.
 *
 * THE APP'S OWN NAME, when it gives one (`resolveHttpApiAppName`), rides the
 * provenance for the chat and the model to show, as it says. It is display only.
 *
 * ATTRIBUTION, NEVER REACH OR AUTHORITY. The token is the installation's full
 * credential and already reaches `chat.send` over the WebSocket, so the
 * endpoints still accept any chat the header names, and the turn's owner
 * authority is what it was (operator ruling on #772, 2026-09-24).
 */
export function resolveSharedTokenHttpInputProvenance(params: {
  sessionKey: string;
  surface: HttpApiSourceChannel;
  appName?: string;
}): InputProvenance | undefined {
  if (hasActiveVoiceCall(params.sessionKey)) {
    return undefined;
  }
  const appName = sanitizeHttpApiAppName(params.appName);
  return { kind: "external_user", sourceChannel: params.surface, ...(appName ? { app: { name: appName } } : {}) };
}
