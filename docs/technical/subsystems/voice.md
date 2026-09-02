# Voice

This page explains how [Voice](../../parts/voice.md) works.

Voice is not a separate agent or a separate history. A spoken turn enters the same session as a typed one, is routed by the same rules, and reaches the same tools and memory. Only the transport differs: a dedicated Python service carries the audio, the runtime carries the conversation.

Three surfaces share one setup. A voice message is recorded in the composer and transcribed on arrival, a live call opens a real-time audio socket to the voice service, and speak back has a written reply spoken as well as shown.

Live calls are beta. The call button carries an Experimental badge and shows a dialogue titled "Voice Mode (Beta)" on first use, acknowledged per browser under `voice-beta-acknowledged`.

## The components

| Piece | Where | What it does |
|---|---|---|
| voice-bot | `services/voice-bot/` | FastAPI service running one Pipecat pipeline per call. Serves `/start`, `/ws/{session_id}`, `/end`, `/calls/{call_id}`, `/tunnel` and `/health`, on port 7860 by default. |
| Browser client | `ui/src/components/voice/wsClient.ts` | Captures the microphone through an AudioWorklet at 16 kHz PCM16 and plays returned audio through a second worklet. Protobuf frame types are vendored in `ui/src/lib/pipecat-ws/frames.ts`. |
| Voice orb | `ui/src/components/voice/VoiceOrb.tsx` | Call surface: level animation, word captions, mute with the microphone list, disconnect, reconnect inside a ten second window. |
| Call state | `runtime/src/voice/` | Call registry and preparation leases (`sessions.ts`), the outbound tunnel client (`tunnel.ts`), per-agent settings (`config.ts`), credentials (`credentials.ts`), speak back (`conversation-modes.ts`). |
| RPC surface | `runtime/src/gateway/server-methods/voice.ts` | Thirteen `voice.*` methods plus `chat.mode`. |

## Voice messages

A recording made with the composer mic is uploaded like any other attachment, transcribed before the turn starts, and its transcript prepended to the message text. By the time it reaches the queue it is plain text, so the ordinary rules decide whether it opens a new turn or steers the running one.

Transcription happens in `runtime/src/gateway/server-methods/agent-audio-transcription.ts`, through the shared media-understanding runner with provider `groq` and model `whisper-large-v3-turbo`. Without that credential the send is refused rather than silently dropped.

Only recordings are transcribed. `webchatTranscribableAttachments` accepts a workspace audio reference only when its `origin` is `voice-recorder`, so paperclip audio stays an ordinary file. Enforcing that server-side makes it a rule rather than a browser convention.

## A live call

Starting a call is a three-step handshake, so it is never left half open while a first-use microphone prompt sits on screen.

1. The browser calls `voice.session.start`. The runtime resolves both provider credentials, registers the call, mints a short-lived voice token, arms a two minute preparation lease, and returns the browser-facing voice-bot URL.
2. The runtime primes the call through `voice.session.prime`, which appends a typed `mode-change` system entry and runs one hidden turn. That turn creates the transcript, loads the `channel-voice` skill and tells the model live voice is active. A new chat has no transcript before its first turn, so a start marker appended directly would be a silent no-op.
3. The browser posts to the voice service's `/start`, which registers a pending session and returns a relative `wsUrl`. The browser opens that WebSocket, and only then does the voice service acknowledge the exact call attempt back to the runtime, clearing the lease. A pending session that never connects expires after 120 seconds.

Every attempt carries a fresh `instanceId`, and both sides require every locator to match, so cleanup from an older attempt cannot end a newer call reusing the same chat session key.

Once the socket is open the pipeline runs inline in the WebSocket handler:

1. `transport.input` receives 16 kHz PCM16 audio frames from the browser.
2. Speech to text produces transcription frames, screened by a noise filter and a turn-admission stage before they become a turn.
3. The user aggregator builds the message array, and a buffer stage adds context from any failed or interrupted previous turn.
4. The LLM stage sends the turn back through the tunnel to the runtime's OpenAI-compatible endpoint.
5. Control tag processors and the say filter shape the text reaching text to speech, which returns audio for `transport.output` to serialise.
6. A context reset stage clears the local message array. The runtime owns the history through the session key, so the service sends only the system and user messages per turn.

Spoken turns are routed, not pinned. The request carries `x-easy-routing-surface: voice` and an unqualified `agent:<id>` model, so routing rules for the voice surface decide. A provider-qualified model id counts as an explicit override and wins, as does a model pinned on the call.

### Interruption

The rule is interrupt to cancel. Real speech from the caller always wins, and nothing in the pipeline suppresses it. An interruption cancels the in-flight model call, and the partial text already produced returns as context on the next turn, so the model resumes where it was cut off.

Turn admission softens the edges rather than blocking them: a weak single word during a reply is dropped, while multi-word speech and the urgent words `cancel`, `enough`, `no`, `pause`, `quiet`, `stop` and `wait` cut through at once.

### Spoken text and control tags

Only text inside a `[[e:say]]` block is spoken; anything outside it is shown on screen and stays silent. The rules the model follows are the `channel-voice` skill, force-loaded from the live call registry for the call's duration.

Two square-bracket tags are consumed by the service before speech: `[speed: X.X]` changes and persists the speaking rate, `[hangup]` arms an intentional hang-up. Other bracket controls belong to the speech provider and pass through untouched. The thread strips all of them for display.

Connection cues spoken when the socket opens are queued with `append_to_context=False`, so they never reach the agent context or the transcript.

## The network path

The voice service runs apart from the installation, which is not reachable from it, so the runtime connects outbound and the service calls back down the same socket.

| Hop | Direction | Needs |
|---|---|---|
| Runtime to voice service | Outbound WebSocket to `/tunnel` at `VOICE_BOT_URL` | Egress from the installation, nothing inbound. It authenticates with the runtime's own token (`EASY_GATEWAY_TOKEN`), whose hash becomes the `gateway_id` the service addresses it by. Model requests and call control travel back through this socket. |
| Browser to voice service | HTTPS `POST /start` and `/end`, then a WebSocket to `/ws/{session_id}` under `VOICE_BOT_PUBLIC_URL` | A browser-reachable URL behind one reverse-proxy prefix serving both HTTP and WebSocket. |
| Voice service to speech providers | Streaming speech to text and text to speech | Egress from wherever the service runs. |

`VOICE_AUTH_SECRET` is shared between the two sides: the runtime mints an HMAC token over the session key and an expiry five minutes ahead, and the service verifies it. With `VOICE_BOT_URL` unset, `voice.config.get` reports `voiceEnabled: false` and the call button is hidden, with no fallback. Both URLs fall back to `voice.botUrl` and `voice.publicBotUrl` in `easy.json` for local development.

## Speak back

Speak back is a session-scoped conversation mode rather than a call. `chat.mode` turns it on, the agent loads the `audio-respond` skill, and each reply is voiced with the `audio_say` tool, which writes an MP3 into the agent's workspace and returns metadata the chat renders as an inline player. A live call takes precedence, so speak back pauses while one is registered.

## Configuration

Two provider ids are supported for calls and for `audio_say`: `elevenlabs`, defaulting to `scribe_v2_realtime` and `eleven_flash_v2_5`, and `openai`, defaulting to `gpt-4o-mini-transcribe` and `gpt-4o-mini-tts`. With both directions set to `openai` the call runs in realtime mode, on a shorter pipeline; any other pairing runs the chained one. Mixing providers is valid, but an agent holding a voice from one and no saved provider for the other is the classic misconfiguration, so `voice.session.start` resolves both credentials before registering the call and fails as an ordinary start error.

Credentials are Vault-native: a stored credential is a Vault reference plus the metadata the UI lists, resolved per request under a use-only grant scoped to `voice:<provider>`. Browser payloads never carry a provider secret.

Per-agent settings live in `voice-config.json` inside that agent's workspace: provider, model, voice id, spoken instructions and speed, for each direction. `voice.config.get` and `voice.config.set` read and write them, as does the `voice_setup` agent tool, whose actions are `save_credential`, `list_voices`, `set_voice` and `get_config`. On screen they sit on the agent's own page, Manage > Agents (`/agents`), under the Advanced tab.

Admin > Voice (`/admin/voice`) holds two panels. Voice Defaults is a per-browser preference for the default speech settings and the microphone, saved nowhere on the server. Voice Health runs four checks against the real path, reading `voice.tunnel.status` and `voice.tunnel.ping`: `VOICE_BOT_URL` configured, tunnel connected, tunnel round-trip, and voice credentials stored. Admin > Voice Harness (`/admin/voice-harness`) is a standalone voice page for diagnostics, hidden until the Advanced toggle is on.

## Related

- [Services](../services/README.md)
- [Models, providers and routing](models.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Tools and tool policy](../runtime/tools.md)
- [Skills mechanism](../runtime/skills.md)
- [Vault](vault.md)
- [Configuration](../runtime/configuration.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Environment variables](../reference/environment.md)
- [Voice](../../parts/voice.md), the customer page
