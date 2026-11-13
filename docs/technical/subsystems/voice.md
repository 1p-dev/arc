# Voice

This page explains how [Voice](https://docs.1p.dev/parts/voice/) works.

Voice is not a separate agent or a separate history. A spoken turn enters the same session as a typed one, is routed by the same rules, and reaches the same tools and memory. Only the transport differs: a dedicated Python service carries the audio, the runtime carries the conversation.

Three surfaces share one setup. A voice message is recorded in the composer and transcribed on arrival, a live call opens a real-time audio socket to the voice service, and speak back has a written reply spoken as well as shown.

Live calls are beta. The call button carries an Experimental badge and shows a dialogue titled "Voice Mode (Beta)" on first use, acknowledged per browser under `voice-beta-acknowledged`.

## The components

| Piece | Where | What it does |
|---|---|---|
| voice-bot | `services/voice-bot/` | FastAPI service running one Pipecat pipeline per call. Serves `/start`, `/ws/{session_id}`, `/end`, `/calls/{call_id}`, `/tunnel` and `/health`, on port 7860 by default. |
| Browser client | `ui/src/components/voice/wsClient.ts` | Captures the microphone through an AudioWorklet at 16 kHz PCM16 and plays returned audio through a second worklet. Protobuf frame types are vendored in `ui/src/lib/pipecat-ws/frames.ts`. |
| Voice orb | `ui/src/components/voice/VoiceOrb.tsx` | Call surface: level animation, word captions, mute with the microphone list, disconnect, reconnect inside a ten second window. |
| Call state | `runtime/src/voice/` | Call registry and preparation leases (`sessions.ts`), the outbound tunnel client (`tunnel.ts`), per-agent settings (`config.ts`), each voice provider's connection (`connection.ts`) and its voices (`provider-voices.ts`), speak back (`conversation-modes.ts`). |
| RPC surface | `runtime/src/gateway/server-methods/voice.ts` | Fourteen `voice.*` methods plus `chat.mode`. |

## Voice messages

A recording made with the composer mic is uploaded like any other attachment, transcribed before the turn starts, and its transcript prepended to the message text. By the time it reaches the queue it is plain text, so the ordinary rules decide whether it opens a new turn or steers the running one.

Transcription happens in `runtime/src/gateway/server-methods/agent-audio-transcription.ts`, which asks `runtime/src/media-understanding/recording-transcriber.ts` for the provider and runs the shared media-understanding runner. The order is the provider chosen for files on Admin > Voice Models (`tools.media.audio.models`), then Player One Provider (`player-one-voice`, the platform's key, voice only; `runtime/src/canon/player-one-voice.ts`), then the operator's connected providers that transcribe, in provider order; the next is tried when one cannot serve on its account (its connection cannot serve, its key is refused, its plan or region does not carry the model, or it is out of billing or quota); any other failure (the clip itself, a timeout, a provider outage) ends the chain. Each takes its catalogue `transcription` default unless the choice names a model. The transcribers are OpenAI, Groq and Player One Provider on the OpenAI-compatible route, Deepgram, Google and Mistral, and since v0.3.263 xAI (`runtime/extensions/xai/media-understanding-provider.ts`) and ElevenLabs (`runtime/src/media-understanding/elevenlabs-provider.ts`). Every transcriber, ElevenLabs included, runs on its provider's connection (`runtime/src/media-understanding/provider-connection.ts`); ElevenLabs connects on its own card under Providers. xAI's `language` field only switches on formatting, so the operator's language is sent to xAI only when it is one of the languages xAI formats in. The language sent is the operator card's, else the browser's, which the UI sends once per connection. With no provider able to transcribe, the send is refused rather than silently dropped.

Only recordings are transcribed. `webchatTranscribableAttachments` accepts a workspace audio reference only when its `origin` is `voice-recorder`, so paperclip audio stays an ordinary file. Enforcing that server-side makes it a rule rather than a browser convention.

## A live call

Starting a call is a three-step handshake, so it is never left half open while a first-use microphone prompt sits on screen.

1. The browser calls `voice.session.start`. The runtime resolves each direction's provider connection (`runtime/src/voice/connection.ts`), registers the call, arms a two minute preparation lease, and returns the browser-facing voice-bot URL.
2. The runtime primes the call through `voice.session.prime`, which appends a typed `mode-change` system entry and runs one hidden turn. That turn creates the transcript, loads the `channel-voice` skill and tells the model live voice is active. A new chat has no transcript before its first turn, so a start marker appended directly would be a silent no-op.
3. The browser calls `voice.bot.start`, and the runtime posts the call's signed start to the voice service's `/start`, which registers a pending session and returns a relative `wsUrl`. The browser opens that WebSocket, and only then does the voice service acknowledge the exact call attempt back to the runtime, clearing the lease. A pending session that never connects expires after 120 seconds.

Every attempt carries a fresh `instanceId`, and both sides require every locator to match, so cleanup from an older attempt cannot end a newer call reusing the same chat session key.

Once the socket is open the pipeline runs inline in the WebSocket handler:

1. `transport.input` receives 16 kHz PCM16 audio frames from the browser.
2. Speech to text produces transcription frames, screened by a noise filter and a turn-admission stage before they become a turn.
3. The user aggregator builds the message array, and a buffer stage adds context from any failed or interrupted previous turn.
4. The LLM stage sends the turn back through the tunnel to the runtime's OpenAI-compatible endpoint.
5. Control tag processors and the say filter shape the text reaching text to speech, which returns audio for `transport.output` to serialise.
6. A context reset stage clears the local message array. The runtime owns the history through the session key, so the service sends only the system and user messages per turn.

Spoken turns are routed, not pinned. The request carries `x-player-one-routing-surface: voice` and an unqualified `agent:<id>` model, so routing rules for the voice surface decide. A provider-qualified model id counts as an explicit override and wins, as does a model pinned on the call.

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
| Runtime to voice service | Outbound WebSocket to `/tunnel` at `VOICE_BOT_URL`, and HTTP `POST /start` and `/end` on the same service | Egress from the installation, nothing inbound. It authenticates with a credential derived from the runtime's own token (`PLAYER_ONE_GATEWAY_TOKEN`), and a hash of that credential is the `gateway_id` the service addresses it by; the token itself is not sent. Model requests and call control travel back through this socket. The runtime starts and ends each call's voice-service side on the browser's behalf (`voice.bot.start`, `voice.bot.end`), at `VOICE_BOT_URL` with its scheme made HTTP and `/tunnel` dropped. |
| Browser to voice service | A WebSocket to `/ws/{session_id}` under `VOICE_BOT_PUBLIC_URL`, and nothing else | A browser-reachable URL behind one reverse-proxy prefix. The browser never makes an HTTP request to the voice service: on Kubernetes its public URL is another origin, and the UI's `connect-src 'self' ws: wss: blob:` refuses an https request there but allows the `wss:` socket (#903). |
| Voice service to speech providers | Streaming speech to text and text to speech | Egress from wherever the service runs. |

With `VOICE_BOT_URL` unset, `voice.config.get` reports `voiceEnabled: false` and the call button is hidden, with no fallback. Both URLs fall back to `voice.botUrl` and `voice.publicBotUrl` in `1p.json` for local development.

### Who may act for a runtime

One voice service serves every installation on a cluster, so each request says which runtime it acts for and proves it. The checks are in `services/voice-bot/src/voice_bot/auth.py`.

- **The tunnel.** The runtime sends `credential`, an HMAC of its token (`runtime/src/voice/gateway-identity.ts`, the one place the id is derived), with `gatewayId = sha256(credential)[:32]`, and the service accepts the tunnel only when the two match. A runtime that reconnects replaces its own tunnel, and a call in progress follows it there, because every request of a call looks its tunnel up by the id. The token handshake of runtimes before 0.3.285 (`gatewayId = sha256(token)[:16]`) is refused.
- **`/start`.** The runtime signs each start (`voiceTokenV2`): an HMAC keyed by its tunnel credential over the gateway id, the agent, the session key and an expiry at most five minutes ahead. The service checks it against the credential of the runtime's connected tunnel, so a start is refused while that tunnel is not connected (503), and when the signature is missing, wrong or stale (401). Nothing else starts a call: the shared-secret `voiceToken` of runtimes before 0.3.282 is not read. The signature never reaches the browser.
- **`/end` and `/calls/{call_id}`.** The caller names one of the call's own ids: the service's `sessionId` from `/start` (every web UI version sends it on `/end`) or the runtime's `instanceId` (`voice.bot.call` adds it as a query parameter). The session key and the call id alone do not end or show a call.

Every check refuses what it cannot prove; there is no setting that lets a failed check through. A refusal logs one `voice-auth refused: check=<tunnel|start|end|calls> reason=<code> gateway=<id>` line, never a secret.

What the service keeps is in memory and per process: the tunnel connected under each gateway id, with the credential it proved. A restart forgets them until each runtime reconnects, which it does within half a minute, and a second replica would know only its own tunnels, which is why the service runs as one.

## Speak back

Speak back is a session-scoped conversation mode rather than a call. `chat.mode` turns it on, the agent loads the `audio-respond` skill, and each reply is voiced with the `audio_say` tool, which writes an MP3 into the agent's workspace and returns metadata the chat renders as an inline player. A live call takes precedence, so speak back pauses while one is registered.

## Configuration

Two provider ids are supported for calls and for `audio_say` (`VOICE_CALL_PROVIDERS` in `runtime/src/canon/voice-speech-models.ts`): `elevenlabs` and `openai`. The models are the catalogue's, each provider's default for a purpose (`defaultFor` on its rows, read when asked): at revision 179, `scribe_v2_realtime` and `eleven_flash_v2_5` on ElevenLabs, `gpt-transcribe` and `gpt-4o-mini-tts` on OpenAI, with Eleven v4 (`eleven_v4`) as ElevenLabs' narration default for `audio_say`'s expressive route. With both directions set to `openai` the call runs in realtime mode, on a shorter pipeline; any other pairing runs the chained one. A Fast voice call transcribes the caller's side with OpenAI's live-call transcription model, the one a chained OpenAI call listens with (the voice service keeps the session's model only when `OPENAI_STT_SERVER_VAD` in `speech_models.py` holds it, as a chained call does, and otherwise falls back to `OPENAI_STT`). The pinned Pipecat cannot read OpenAI's session reply for `gpt-transcribe`, which carries `languages`, so the voice service patches it at import (`pipecat_transcription_patch.py`) until a Pipecat release reads it.

A live call speaks only with a speech row served on the socket the voice service speaks for that provider (v0.3.273). A speech row names its sockets (`sockets`), and `LIVE_CALL_SPEECH_SOCKET` records the one the voice service uses: ElevenLabs' Text to Speech socket, on which ElevenLabs serves no v3 or v4 model, so Eleven v4 and Eleven v4 Turbo speak in `audio_say` and narration but not on a call. OpenAI's live replies go to its HTTP speech endpoint, which takes every row. `voice.session.start` sends a stored model the socket does not serve as the first that it does serve of the installation's pick, the catalogue's speech default and the provider's other speech rows, and logs the replacement; `models.purposes` marks such rows `liveCalls: false`, and `voice_setup set_voice` stores one and says what live calls speak with. A row may also list the voice settings it takes (`voiceSettings`, on the v4 rows): ElevenLabs requests then send only those, logging what they drop once per model, and `audio_say` reports what it did not send. Mixing providers is valid, but an agent holding a voice from one and no saved provider for the other is the classic misconfiguration, so `voice.session.start` resolves both connections before registering the call and fails as an ordinary start error, with the sentence that names the Providers page.

Voice keeps no key of its own (one provider connection, phase 6, 2026-11-12). A live call, `audio_say`, `voice_setup`'s reads, spoken replies (`runtime/src/tts/tts.ts`), Talk and the telephony plugin take ElevenLabs' or OpenAI's key and endpoint from the provider's connection on the Providers page, through the provider access seam (`runtime/src/agents/providers/provider-access.ts`), and nothing else: no environment variable, no config key (`messages.tts.*.apiKey` and `.baseUrl`, Discord's, `talk.*.apiKey`, the telephony plugin's three keys were retired and are removed on load, `runtime/src/config/retired-voice-keys.ts`) and no voice key store (`voice-bindings.json` and the older per-agent `voice-credentials.json` are no longer read, except for the provider names the re-add notice reports). A provider connected only by a sign-in answers "needs an API key". The call's `sttCredentialId` and `ttsCredentialId` are the connection's account ids; the voice service asks for the keys over the tunnel (`control.start`) and gets each direction's key and account, never an endpoint, since it builds its own socket URLs to the provider's public hosts. The voice service reads no provider key from its environment. `voice.connections` answers each voice provider's connection for the pages. Browser payloads never carry a provider secret.

Per-agent settings live in `voice-config.json` inside that agent's workspace: provider, model, voice id, spoken instructions and speed, for each direction. `voice.config.get` and `voice.config.set` read and write them, as does the `voice_setup` agent tool, whose actions are `list_voices`, `set_voice`, `get_config` (which also lists each voice provider's connection), `get_voice` and `get_account`. On screen they sit on the agent's own page, Manage > Agents (`/agents`), under the Advanced tab.

Admin > Voice Models has two tabs. Models (`/admin/voice`) holds the installation's voice models from `models.purposes`: one pick per voice provider for spoken replies, narration, live-call transcription and Fast voice (`agents.defaults.voiceModels`), read after an agent's own pin and before the catalogue's default, and one pick for file transcription (`tools.media.audio.models`). The file transcription list offers only providers the operator has connected, Player One Provider first where the platform key exists, each named with its account kind; a connected provider that is switched off stays, greyed, and so does one holding the saved pick. Health and agents (`/admin/voice/health`) runs four checks against the real path, reading `voice.tunnel.status` and `voice.tunnel.ping`: `VOICE_BOT_URL` configured, tunnel connected, tunnel round-trip, and the voice providers' connections (`voice.connections`); below them a read-only table shows each agent's voice from `voice.config.get`. The call profile and the microphone stay a per-browser preference, on the Voice Harness and the recorder. Admin > Voice Harness (`/admin/voice-harness`) is a standalone voice page for diagnostics, hidden until the Advanced toggle is on.

## Telephony

Phone calls run through the same voice mechanism, with a telephony provider in place of the browser and the voice bot. Player One never carries audio: the provider does speech to text before a turn and text to speech after it, and the runtime only ever sees text. The code is `runtime/src/voice/telephony/`, the agent-facing contract is the `phone-lines` skill, and the speech style on a call is pinned by `channel-voice`. The design of record is `private-repo/1p/plans/voice/sections/03-telephony-bridge.md` (issue #523).

**A line is a key.** `phone_line register` mints an `ek_` API key scoped to one agent and stores the line's settings against it in an SQLite line store (`line-store.ts`, `lines.ts`): provider, numbers, which numbers are the operator's, a mode, the control recipe and an optional flush token. The key and the webhook secret are minted straight into two vault items owned by the operator in the chat's project, and the receipt carries references, never values. The provider is given the installation's `/v1` URL and that key as its custom LLM, and appends `/chat/completions` itself. End-of-call events go to `/webhooks/<lineId>` on the existing ingress (`webhook.ts`), authenticated by the webhook secret. There are no per-provider adapters: any provider that takes an OpenAI-compatible URL plus a key, posts events to a webhook and exposes a say and an end control can be wired by the agent from the skill. Vapi is the first with a worked recipe, proven on mai; carriers such as Twilio and Telnyx are imported into the provider and never seen by the runtime.

**Every turn is one request.** A request carrying a line key arrives on the chat-completions surface (`request.ts`). The call id comes from the body. On the first turn the resolver (`resolver.ts`) picks the chat: a call token in the call metadata, minted by `phone_line prepare` when the agent placed the call, resolves to the chat it was prepared in; a caller on one of the operator's numbers lands in the agent's main chat; anyone else gets a fresh per-call chat named by `buildVoiceSessionKey`. `startVoiceSession` then opens a session with transport `telephony`, direction and numbers, and writes the started entry. On every turn the newest caller utterance runs as an ordinary user turn wrapped in the untrusted-sender envelope the channels use, sender "Caller" plus the number as `senderLabel` (`caller-turn.ts`), on surface `voice`, through `deliverSystemSessionInput`, and the reply streams back to the provider from the run's own entry. The provider sends the whole history each time, and the bridge never re-appends it. Every phone turn is non-owner: caller ID routes, it does not authenticate.

**Where a caller's words go.** One lookup, `voice/telephony/caller-chat.ts`, holds every number-to-chat rule and applies them in order: an outbound call token names the chat it was prepared in (resolved before the lookup); then a binding for the caller's number, which may point at the main chat, at per-call, or at one of the agent's own session keys; then one of the operator's numbers, to the main chat; then the line's `callerChats` policy, `per-caller` by default or `per-call` for the older behaviour; and a withheld or unreadable number falls to a per-call chat. A per-caller chat uses the repository's canonical direct shape, `agent:<agentId>:telephony:<lineId>:direct:<E.164>`, built with the channels' own `buildAgentPeerSessionKey` and never hand-formatted, so the same number lands in one chat every time with the started and ended markers bracketing each call. Numbers are normalised to E.164 by libphonenumber-js on the way in, and callers match on that form. Authority stays with the operator numbers alone: a binding routes, it never authenticates. The line stores `callerChats` and `bindings` (schema 4); register and update refuse a policy outside the two, a chat that is not this agent's, and a number bound twice, and an empty binding list clears them. The resolver's first-turn journal line names the decision it took.

**What is spoken.** Only the text inside the say block is streamed to the provider (`spoken-stream.ts`); everything outside it is shown in the chat and never spoken, and a reply with no say block speaks nothing, as on a browser call. A line's flush token is written after each closed say block so a provider that buffers text speaks the block at once. `[hangup]` after the closing tag ends the call once that reply has played. Thinking is forced off on a phone turn, above the chat's own level, until a default routing rule for the `telephony` scope carries `[off]` on its entries.

**Live control.** While a call is live the provider owns the turn clock. A message the operator types into the chat is appended and the provider is poked through the line's control recipe (`control.ts`, `phone_line control`: speak, append a message, end), so it requests a turn and the agent answers the operator in chat and the caller in speech within that one turn.

**The sandbox's voice.** A sandboxed agent gets one verb, `call_say({ text, end? })`, registered beside `phone_line` in the harness tool bridge (`player-one-tools.ts`) and on the jail floor by name. It is `phone_line control` with the run's own session key and nothing to point elsewhere: `say`, or `say-and-end` when `end` is true, refused truthfully when no call is registered on the chat or the line's recipe lacks the action, and answering `ok` rather than the provider's body. The `call-reply` skill, force-loaded for sandbox runs only, is what tells it to speak rather than type.

**Ending.** Three triggers, one exit (`exit.ts`): the provider's end-of-call webhook, the agent's `[hangup]`, or three minutes without a turn. Each calls `endVoiceSession` and `recordVoiceCallEnded`, removing the registry row and appending the ended entry. When the exit has to ask the provider to end the call, `endTelephonyCall` follows one protocol and concludes nothing from a refusal alone: it posts the recipe's end action; on a refusal it waits up to five seconds for the line's end-of-call event, which the webhook consumer hands to the waiting exit rather than ending the call a second time; without the event it posts end once more; if that is refused it posts the recipe's say-and-end terminator (for Vapi, a say with `endCallAfterSpoken` and one word) and waits for the event again; only when all of that fails is the outcome recorded as provider-refused-hangup. Every failed post logs the provider's status and body, each post reads the live registry row for the freshest control URL, and the session stays registered while the provider is asked, so a caller who keeps talking still gets a turn. The result carries `providerEnd` (accepted, confirmed, accepted-on-retry, terminator, refused) and the provider's own reason when its event confirmed the end. The recipe's Vapi step sets the assistant's `endCallPhrases` to one exact phrase, because a list of common words ends the call on any reply containing one, and both the recipe and `channel-voice` make the goodbye the last thing spoken: the provider ends the call on the phrase and the handset can take seconds to drop.

**Persistence.** Calls live in one `calls` table beside the lines: provider call id, call token, line id, chat session key, transport, direction, from, to, started, last turn, ended, outcome. The in-memory voice session registry stays the hot path, `touchVoiceSession` stamps the last turn, and at boot (`boot.ts`) rows with a last turn inside the idle lease are rehydrated while older open rows are ended with the ended entry written. Browser calls are untouched.

**Modes.** A line carries `brain` or `consult`. In `brain`, the shipped mode, the provider calls the runtime for every turn, so every word is the agent's. `consult` is designed and not built: the provider's own fast model talks to the caller in a persona built from the agent's identity and asks the agent, through the same webhook, only when the caller needs memory, tools or workspace state, with the answer delivered through the control `say` action.

**The tool.** `phone_line` has `list`, `register`, `update` (name, mode, numbers, operator numbers, control recipe and flush token change in place; key, secret, id, agent and provider stay), `remove` (revokes the key, drops the webhook and deletes the two vault items), `test`, `prepare` and `control`. A line registered before its secrets lived in the vault is refused on every turn with `phone_line_reregister` and shown as `re-register` by `list`. The runtime methods are `phoneLine.end` in `gateway-methods.ts` and the page's `phoneLine.list`, `phoneLine.calls`, `phoneLine.update`, `phoneLine.test` and `phoneLine.remove` in `admin-methods.ts`, each refused without the admin scope. In the chat a call opens with a card naming the direction, number, provider and line and closes with one giving the length and one of seven endings (the caller hung up, the agent hung up, the operator hung up, silence, a runtime restart, unanswered, or ended from our side with the provider refusing, which may leave the line up). While it runs, a red banner above the composer carries a timer and a **Hang up** button; the caller's words appear as their own turns headed "Caller" with the number in a panel marked Spoken, the agent's spoken words wear the same panel, and anything the agent wrote that was not read aloud sits in a dashed box marked "To you, not spoken".

**The page.** Admin > Communications > Phone lines (`/admin/phone-lines`, `ui/src/pages/admin/AdminPhoneLines.tsx`, since v0.3.187) has two blocks. Lines lists each line with its status (Ready, or Needs re-registering), provider, agent, numbers, operator numbers, callers' chats policy and number rules, the masked key prefix and the recipe's control actions, and the Model URL and Webhook URL to copy into the provider. Each line has Test (the `test` checklist), Edit (the fields `update` changes in place, in `ui/src/components/phone-lines/PhoneLineEditor.tsx`) and Remove (the tool's `remove`, after a confirmation). Calls lists every call newest first, fifty at a time, with its direction, number, length and how it ended, an Open chat link, and Hang up on a live call. Registering a line has no form: the operator asks the agent, and the `phone_line` tool's `register` is the only way in.

Open at the time of writing: a hosted proof on a tenant, the per-provider flush cue when a second provider is wired, and the default telephony routing rule that lets the forced-off input be deleted.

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
- [Voice](https://docs.1p.dev/parts/voice/), the customer page
