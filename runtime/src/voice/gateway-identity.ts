/**
 * This runtime's identity on the shared voice-bot: the one owner of how it is
 * derived, read by the voice tunnel (`tunnel.ts`) and the start signature, so
 * the id the runtime connects with and the id it names in a call cannot drift
 * apart.
 *
 * The runtime never sends its token to the voice-bot. It sends a credential
 * derived from it (an HMAC, which cannot be turned back into the token) and a
 * gateway id that is a hash of that credential, so the voice-bot can check the
 * pair without knowing the tenant, and it signs each call start with that
 * credential. The voice-bot accepts nothing else
 * (`services/voice-bot/src/voice_bot/auth.py`).
 *
 * The test vectors in `tunnel.test.ts` and the voice-bot's
 * `tests/test_voice_auth.py` pin both sides to the same bytes.
 */
import { createHash, createHmac } from "node:crypto";
import { VOICE_BOT_CREDENTIAL_LABEL, VOICE_START_PROOF_LABEL } from "../canon/legacy-names.js";

/**
 * Stored formats: the HMAC message the voice-bot credential is derived under
 * and the first line of a signed call start (`auth.py` `START_PROOF_LABEL`).
 * The gateway id a voice-bot knows this runtime by is a hash of the credential,
 * and the voice-bot checks every start with the same bytes, so both keep the
 * spelling they were first written with for good (operator ruling 45,
 * private-repo/1p/plans/rename-player-one/PLAN.md). Declared in `canon/legacy-names.ts`;
 * pinned by `canon/held-stored-formats.test.ts`.
 */
export { VOICE_BOT_CREDENTIAL_LABEL, VOICE_START_PROOF_LABEL };

/** Hex characters in a gateway id derived from the credential. */
export const VOICE_GATEWAY_ID_LENGTH = 32;

/** The key this runtime and the voice-bot share, derived from the runtime token. */
export function deriveVoiceBotCredential(token: string): string {
  return createHmac("sha256", token).update(VOICE_BOT_CREDENTIAL_LABEL).digest("hex");
}

/** The gateway id the voice-bot addresses this runtime by: a hash of the credential. */
export function deriveGatewayIdFromCredential(credential: string): string {
  return createHash("sha256").update(credential).digest("hex").slice(0, VOICE_GATEWAY_ID_LENGTH);
}

/** The gateway id for a runtime token. */
export function deriveGatewayId(token: string): string {
  return deriveGatewayIdFromCredential(deriveVoiceBotCredential(token));
}

/** A call start signed with the credential, over the gateway, the agent, the chat and the expiry. */
export function signVoiceStart(
  credential: string,
  start: { gatewayId: string; agentId: string; sessionKey: string; expires: number },
): string {
  return createHmac("sha256", credential)
    .update(
      [VOICE_START_PROOF_LABEL, start.gatewayId, start.agentId, start.sessionKey, String(start.expires)].join("\n"),
    )
    .digest("hex");
}
