# Voice `call-started` starter fields and backfill traps

Date: 2026-12-15

## `call-ended` shares `surface: "voice"` and `transport` with `call-started`

`recordVoiceCallEnded` in `runtime/src/voice/sessions.ts` writes `data: { surface: "voice", event: "call-ended", callId, transport, ... }` without `startedByOrigin` or `startedByOperatorId`. Any reader that matches `call-started` entries with `data.event === "call-started" || (data.surface === "voice" && typeof data.transport === "string")` also matches `call-ended` and `call-start-failed`, which pollutes per-call starter aggregation with an unattributed entry. Require `event === "call-started"` (allowing the `surface`/`transport` fallback only when `event` is absent for legacy fixtures).

## Strip and gate `startedByOperatorId` wherever `startedByOrigin` is gated

`voice/tunnel.ts` (`control.start`) must strip `startedByOperatorId` alongside `startedByOrigin` from the peer body so the voice-bot peer can never inject an operator id. In `voice/sessions.ts` (`buildRecord`), keep `startedByOperatorId` only when the resolved `startedByOrigin` is `"operator"` and the call is not telephony (preserving the original starter across reconnects and dropping it if a reconnect narrows `startedByOrigin` away from `"operator"`).

## Always stamp `startedByOrigin` on new `call-started` entries

`voiceCallStartedStarterData` in `runtime/src/voice/call-started-data.ts` always writes `startedByOrigin` (defaulting to `"phone"` for telephony and `"api"` otherwise, matching `voiceAskOrigin`), even when a session record has no `startedByOrigin` (such as an unbacked tunnel `control.start`). Omitting `startedByOrigin` would make a post-T-1214 outside call indistinguishable from a legacy pre-T-1214 transcript and let the backfill's legacy fallback credit it to the primary owner.
