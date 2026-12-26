# @1p-dev/voice-call

Official Voice Call plugin for **Player One**.

Providers:

- **Twilio** (Programmable Voice + Media Streams)
- **Telnyx** (Call Control v2)
- **Plivo** (Voice API + XML transfer + GetInput speech)
- **Mock** (dev/no network)

## Install (local dev)

### Option A: install via Player One (recommended)

```bash
1p plugins install @1p-dev/voice-call
```

Restart the Gateway afterwards.

### Option B: copy into your global extensions folder (dev)

```bash
mkdir -p ~/.1p/extensions
cp -R extensions/voice-call ~/.1p/extensions/voice-call
cd ~/.1p/extensions/voice-call && pnpm install
```

## Config

Put under `plugins.entries.voice-call.config`:

```json5
{
  provider: "twilio", // or "telnyx" | "plivo" | "mock"
  fromNumber: "+15550001234",
  toNumber: "+15550005678",

  twilio: {
    accountSid: "ACxxxxxxxx",
    authToken: "your_token",
  },

  telnyx: {
    apiKey: "KEYxxxx",
    connectionId: "CONNxxxx",
    // Telnyx webhook public key from the Telnyx Mission Control Portal
    // (Base64 string; can also be set via TELNYX_PUBLIC_KEY).
    publicKey: "...",
  },

  plivo: {
    authId: "MAxxxxxxxxxxxxxxxxxxxx",
    authToken: "your_token",
  },

  // Webhook server
  serve: {
    port: 3334,
    path: "/voice/webhook",
  },

  // Public exposure (pick one):
  // publicUrl: "https://example.ngrok.app/voice/webhook",
  // tunnel: { provider: "ngrok" },
  // tailscale: { mode: "funnel", path: "/voice/webhook" }

  outbound: {
    defaultMode: "notify", // or "conversation"
  },

  streaming: {
    enabled: true,
    streamPath: "/voice/stream",
    preStartTimeoutMs: 5000,
    maxPendingConnections: 32,
    maxPendingConnectionsPerIp: 4,
    maxConnections: 128,
  },
}
```

Notes:

- Twilio/Telnyx/Plivo require a **publicly reachable** webhook URL.
- `mock` is a local dev provider (no network calls).
- Telnyx requires `telnyx.publicKey` (or `TELNYX_PUBLIC_KEY`) unless `skipSignatureVerification` is true.

## TTS for calls

Voice Call uses the core `messages.tts` configuration for streaming speech on calls. OpenAI and ElevenLabs speak on their provider's connection (Admin → Accounts & Pools): the plugin keeps no speech key or endpoint of its own.

## CLI

```bash
1p voicecall call --to "+15555550123" --message "Hello from Player One"
1p voicecall continue --call-id <id> --message "Any questions?"
1p voicecall speak --call-id <id> --message "One moment"
1p voicecall end --call-id <id>
1p voicecall status --call-id <id>
1p voicecall tail
1p voicecall expose --mode funnel
```

## Tool

Tool name: `voice_call`

Actions:

- `initiate_call` (message, to?, mode?)
- `continue_call` (callId, message)
- `speak_to_user` (callId, message)
- `end_call` (callId)
- `get_status` (callId)

## Gateway RPC

- `voicecall.initiate` (to?, message, mode?)
- `voicecall.continue` (callId, message)
- `voicecall.speak` (callId, message)
- `voicecall.end` (callId)
- `voicecall.status` (callId)

## Notes

- Uses webhook signature verification for Twilio/Telnyx/Plivo.
- Adds replay protection for Twilio and Plivo webhooks (valid duplicate callbacks are ignored safely).
- Twilio speech turns include a per-turn token so stale/replayed callbacks cannot complete a newer turn.
- `responseModel` / `responseSystemPrompt` control AI auto-responses.
- `responsePoolId` names the account pool calls pay from: auto-responses, listening and speech. A named pool pays even where the project of the call's chat doesn't allow it.
- With `responsePoolId` unset, a call pays from the pool of the project its chat is in: the project's default pool, else the first pool it allows, else the Default Pool. A new caller's chat is in Default Project. A pool set on the chat or on its agent doesn't pay for calls.
- The pool is settled when the call connects and holds to its end, for replies, listening and speech. A call is never moved to another pool. A helper chat the agent starts during a call takes over the pool that the line or the project names; where neither names one, the helper follows the caller's chat like any other helper. A helper that took over the call's pool keeps it after the call, also when the project's pools change. The call's record keeps it in `metadata.accountPool`.
- Pools that can't be read are read again for a few seconds; if they still can't be, or the call's pool is deleted, has chat turned off, or has no account that can answer, listen or speak on calls, the caller hears one sentence in the carrier's voice, the call ends, and the operator is told the line, the pool (where it is known) and, with `responsePoolId` unset, the project. To fix it, change the project's Account pools or set `responsePoolId`. The call's record keeps the line, the pool, the project and the reason in `metadata.accountPoolRefusal` (`voicecall tail`).
- A reply that fails for another reason is answered with the same sentence, and the call goes on.
- Voice-call auto-responses enforce a spoken JSON contract (`{"spoken":"..."}`) and filter reasoning/meta output before playback.
- While a Twilio stream is active, playback does not fall back to TwiML `<Say>`; stream-TTS failures fail the playback request.
- Outbound conversation calls suppress barge-in only while the initial greeting is actively speaking, then re-enable normal interruption.
- Twilio stream disconnect auto-end uses a short grace window so quick reconnects do not end the call.
- Media streaming requires `ws` and an OpenAI connection with an API key (Admin → Accounts & Pools); its Realtime transcription runs on that connection. While no account of the call's pool can listen, callers are told that the line can't answer.
