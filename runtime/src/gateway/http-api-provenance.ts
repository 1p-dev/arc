import type { InputProvenance } from "../sessions/input-provenance.js";
import type { HttpApiSourceChannel } from "../sessions/remote-author.js";
import { hasActiveVoiceCall } from "../voice/sessions.js";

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
 * ATTRIBUTION, NEVER REACH OR AUTHORITY. The token is the installation's full
 * credential and already reaches `chat.send` over the WebSocket, so the
 * endpoints still accept any chat the header names, and the turn's owner
 * authority is what it was (operator ruling on #772, 2026-09-24).
 */
export function resolveSharedTokenHttpInputProvenance(params: {
  sessionKey: string;
  surface: HttpApiSourceChannel;
}): InputProvenance | undefined {
  if (hasActiveVoiceCall(params.sessionKey)) {
    return undefined;
  }
  return { kind: "external_user", sourceChannel: params.surface };
}
