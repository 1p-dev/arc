---
created: 2026-03-12
updated: 2026-07-24
---

# Voice Orb UI Component

Self-contained voice call component. Commit `2e8f5ec`.

## Key files
- `ui/src/components/voice/VoiceOrb.tsx` -- main component
- `ui/src/pages/TestVoice.tsx` -- test page (route `/test-voice`)

## Architecture
- Pure CSS (radial gradients, box-shadows, transitions) + Canvas 2D for waveform ring
- Three.js was tried and abandoned: alpha blending issues made the sphere nearly invisible across 5+ attempts
- Transport is `WebSocketVoiceClient` (`ui/src/components/voice/wsClient.ts`) -- a self-contained WebSocket client (not WebRTC), imported by both voice UIs (`VoiceOrb.tsx:3`, `Voice.tsx:3`). It exchanges vendored protobuf frames from `@/lib/pipecat-ws/frames` (`ui/src/lib/pipecat-ws/`, vendored from `@pipecat-ai/websocket-transport` v1.6.1, BSD-2-Clause); mic capture runs through an inline AudioWorklet based on pipecat-ai wavtools
- Superseded transport (the 2026-03 original): the Pipecat React SDK over WebRTC -- `PipecatClient` + `SmallWebRTCTransport`, with `PipecatClientProvider` + `PipecatClientAudio` mounted in a zero-layout fixed container (to prevent layout interference) and the logger at `LogLevel.WARN` to mute RTVI message spam. None of that survives in the code: there is no `@pipecat-ai` dependency in `ui/package.json`, and the only remaining trace is a stale comment at `ui/src/pages/Voice.tsx:453`

## Phases
`idle` | `connecting` | `connected` | `disconnecting`

Transport states `initializing`/`initialized` map to `connecting` (not idle) to prevent blink on first click.

## Features
- **Audio reactivity**: combined remote + local audio levels drive orb scale (0.12 multiplier) and glow spread
- **Word captions**: `onBotOutput` with `aggregated_by === "word"`, 200ms delay for audio sync. Vertical animation with 3D perspective zoom-away (`translateZ`). Active word yellow, fading words white. Circular clip so words never escape orb boundary. Auto-fade after 3s of no new words.
- **Mute toggle**: Mic icon centred when idle, slides to bottom as Apple-style squircle when connected. `stopPropagation` on squircle so orb click ends call, squircle click toggles mute.
- **Waiting indicator**: 7 horizontal bars pulsing sideways (`scaleX`), centre widest, outer bars taper. Shows when `waiting && words.length === 0`. Triggered by `onUserStoppedSpeaking`, cleared by `onBotStartedSpeaking`/`onUserStartedSpeaking`. As of 2026-07-16 the orb also enters the waiting state as soon as the caller's turn is accepted (the `user-llm-text` event), instead of only on `onUserStoppedSpeaking` and instead of waiting for the transcript hold timer -- see Live activity bridge.
- **Connecting animation**: site-wide rotating conic-gradient border (`border-rotate` from index.css) + `orb-breathe` scale animation
- **Specular reflections**: two highlights with slow-drifting keyframe animations (12s and 15s cycles)
- **Error clearing**: errors auto-clear on `onConnected` (a successful connect or reconnect) and at the start of each call/reconnect (`VoiceOrb.tsx:774`, `1110`, `1138`, `1322`); transient non-connection errors also self-dismiss after 5s (`VoiceOrb.tsx:815`). Note `wsClient.ts` exposes no `onBotReady` callback, and `onBotStartedSpeaking` does not clear errors.

## Props
- `size` (default 200), `className`, `autoStart` (auto-connect on mount), `onDisconnected` (callback when call ends)
- `statusRight` -- positions status text ("Connecting", "Ending") absolutely to the right of the orb without affecting centering
- `sessionKey` -- passed to prepareVoiceSession to reuse an existing chat session for voice
- `agentId` / `agentIdOverride` -- routes voice call through a specific agent

## Inline chat mode (statusRight)
When used inside the chat thread (not standalone Voice page):
- Orb overlays the chat as absolute-positioned element at bottom of `ThreadPrimitive.Viewport`
- Composer fades to opacity 0 but holds layout space (`pointerEvents: none`)
- Animated spacer (60px -> 90px) pushes chat content up when orb appears
- Slide-up entry via `voice-orb-in` CSS keyframe (400ms ease-out, from `translateY(120%)`)
- Click always dismisses (any phase)
- "Tap to speak" text removed; mic icon shown during connecting
- `onDisconnected` uses `wasConnectedRef` pattern (only fires after reaching `connected`, not on transport init cycling)

## Session sharing
Voice mode reuses the active chat session key instead of creating a separate `:voice:` session. The sessionKey flows: `Index.tsx` -> `ChatArtifactWorkspace` -> `Thread` (as `voiceSessionKey`) -> `VoiceOrb` -> `prepareVoiceSession`. The `:voice:` constraint was removed from the call registry (`runtime/src/voice/sessions.ts`) to accept any session key format.

## Live activity bridge (client-reported response activity)

The chat activity ribbons ([[chat-rendering-and-audio]]) and the orb previously keyed only off `thread.isRunning`, which ends when the agent's text turn finishes. Browser-side TTS can begin playing later, so the ribbons and orb could both read as idle in the gap between rendered text and audible playback.

`VoiceOrb` now reports its own response activity from the accepted `user-llm-text` event until `bot-stopped-speaking`. The chat combines that client signal with `thread.isRunning`, giving one continuous activity indication across the agent-to-TTS hand-off. The orb also enters its waiting state on the accepted turn (see Waiting indicator above), not the transcript hold timer.

Activity clears on caller interruption, playback completion, terminal and no-response failures, failed recovery, call restart, and unmount.

Reconnects previously repeated the hidden agent prime, which could add an unnecessary queued turn to a voice session that was already active. Voice transport recovery now reuses the prepared session ([[surface-presence]]) without issuing another prime.

The voice orb lifecycle test covers the accepted-turn-to-playback boundary, the no-response failure path, and single-prime reconnect behaviour; the focused test, UI typecheck, and targeted lint pass. Full detail in an internal note (live voice client activity bridge).

## Reconnect recovery (bounded, storm-proof)

A non-intentional socket close (or a message matching the connection-issue pattern in
`onError`) routes through `reconnectTriggerRef` into `VoiceOrb.recoverCall(reason)`.
`reconnectingRef` and `intentionalDisconnectRef` gate re-entry; `callGenerationRef` bounds
every await so a superseded start cannot finish a recovery.

`recoverCall` first tells voice-bot the drop is a local reconnect
(`discardVoiceBotAttempt`) and only then runs `disconnectClientOnly()`. Disconnecting first
would race the voice-bot pipeline finaliser and end the gateway call the reconnect is meant
to preserve (an internal note covers the preserve-only scoping on the runtime side).

Budgets live at `ui/src/components/voice/VoiceOrb.tsx:37-41`:
`RECONNECT_WINDOW_MS = 10_000`, `RECONNECT_MAX_ATTEMPTS = 3`, `RECONNECT_BASE_DELAY_MS = 180`,
`RECONNECT_MAX_DELAY_MS = 1_500`, `RECONNECT_SOUND_PATH = "/audio/reconnect-loop.mp3"`.

- The window start is set once per storm (`reconnectWindowStartedAtRef.current ??= Date.now()`),
  so all consecutive reconnects share **one** 10-second recovery window rather than each drop
  getting a fresh one.
- The attempt counter (`reconnectAttemptCountRef`) is cumulative across those reconnects, with
  an explicit ceiling of three attempts. Whichever limit is reached first ends the voice-bot
  and gateway call altogether.
- Both breakers only reset after a connection has been **stable for 10 seconds**: `onConnected`
  arms `reconnectStableTimerRef`, and only when that timer fires are the window start and
  attempt count cleared. A succession of brief connect-drop cycles therefore cannot renew the
  budget indefinitely.
- Backoff per attempt is `min(180 * 1.7^(attempt-1), 1500, remaining)`, capped by the time left
  in the shared window.

On success the guard drops, error/waiting clear, the looping reconnect sound stops, a
`reconnected` in-line system entry is written via `reportVoiceEvent` (RPC `voice.event`, see
an internal note), and `sendModeSpecificReconnectActions` runs the resume
behaviour for the drop mode: `user-speaking` replays the tail of the caller's transcript and
sends "Sorry, you were briefly disconnected. Please continue."; `bot-speaking` sends "One
moment, we have just reconnected.", forwards the interrupted text context, and issues a hidden
"Please continue where you left off." turn.

On exhaustion the order matters: `reconnectAbortRef` is raised, the sound stops, then
`disconnectClientOnly()` and `endCallResources(...)` run, and `reconnectingRef` is lowered only
after both have completed. The surfaced error is
`Voice call stopped after 3 reconnect attempts.` when the attempt ceiling was hit, otherwise
`Could not reconnect: <lastError>` or `Could not reconnect within 10 seconds`.

### The 2026-07-21 reconnect storm

Before this shape existed, `recoverCall` lowered `reconnectingRef` **before** its terminal
`disconnectClientOnly()` teardown. Some transports emit `onDisconnected` synchronously from
`disconnect()`, so with the guard already down the teardown itself started a fresh recovery
cycle. On the wire that read as `voice.session.end` immediately followed by another
`voice.session.start` at sub-second intervals, plus apparently successful
`voice.event reconnected` events whose sockets dropped again at once. The call eventually ended
and its session returned to `status: done` with no active run.

The instability underneath was a deployment skew, not a UI fault: the shared voice-bot image
predated Vault credential-ID resolution for browser-prepared calls. Each WebSocket was
accepted, then the pipeline crashed in `_resolve_stt_api_key`
(`services/voice-bot/src/voice_bot/providers.py:289`) because the secure payload carried credential IDs
rather than raw provider keys. The compatibility fix is `b4a69edde`
(`fix(vault): finish deployment credential wiring`, first tagged in `v0.3.82`):
`services/voice-bot/src/voice_bot/app.py` now computes `needs_gateway_credentials` when the descriptor
has `stt_credential_id`/`tts_credential_id` but lacks runtime keys, and resolves them through
`start_voice_session` over the authenticated gateway tunnel **before**
`validate_voice_session_configuration` runs and before the audio socket opens. Legacy trusted
callers that already supply runtime keys keep working. See an internal note and an internal note.

Regression coverage is in `ui/src/test/voice-orb-lifecycle.test.tsx` (16 tests in the file):
"stops a reconnect storm within one shared recovery window" and "ends the call after three
reconnect attempts even inside the time window", which together prove both limits and confirm
that terminal teardown cannot create another recovery. Typecheck clean at the time of the fix.
Full detail in an internal note (live voice reconnect
storm).

Deployment lesson recorded with the fix: pin and update the shared voice-bot image rather than
relying on a mutable tag. After rollout, verify both that credential IDs resolve without
exposing raw keys and that a deliberately unstable transport performs bounded retries, emits
one final end, and never starts recovery from teardown.

## Hold sound volume
Reduced by 30% in `services/voice-bot/src/voice_bot/bot.py` -- PCM samples scaled by 0.7 after ffmpeg decode in `_decode_hold_sound()`.

## Error visibility (wsClient.ts)

Prior to 2026-03-24, voice bot crashes or abnormal pipeline ends showed nothing in the UI -- VoiceOrb silently returned to idle.

Fix added `_disconnecting` and `_connected` flags to `wsClient.ts`. Server-initiated closes (where `_disconnecting` is false and was connected) now fire `onError` with close reason/code. A 15s heartbeat timer (reset on every received message) catches silent TCP death where no close frame arrives. `cleanup()` clears the timer and resets `_connected`.

The `onError` callback in VoiceOrb displays the error in the orb and sends a diagnostic message to the chat agent (30s debounce).

## Gotchas
- `onUserStartedSpeaking`/`onUserStoppedSpeaking` callbacks work for waiting state detection but were initially suspected of breaking the pipeline (turned out to be coincidental)
- The squircle mute button must use `pointer-events-none` on its outer positioning div, with `pointer-events: auto` only on the squircle itself, so orb clicks pass through to end the call
- Status text uses fixed height + opacity transition (not conditional rendering) to prevent layout shift
- The Composer wrapper in `thread.tsx` (`z-30`) can steal clicks from the orb. VoiceOrb overlay must be `z-40` and Composer outer wrapper must get `pointer-events: none` during voice mode. The `centerFooter` in `Index.tsx` is also `z-30`.
- Audio-reactive scaling (`1 + audioLevel * 0.12`) can push the squircle mute button into z-blocking zones when the bot speaks
- If the orb stays up after the assistant says goodbye, first check whether the LLM emitted the actual `[hangup]` tag. The traced teardown chain is correct when the tag is present; a spoken goodbye without the tag means the call is still active by design.
- A transport can emit `onDisconnected` synchronously from inside `disconnect()`, so code that
  lowers the reconnect guard before its own teardown could re-enter recovery from the teardown.
  The real first line of defence is that `disconnectClientOnly()` nulls `clientRef.current`
  (`VoiceOrb.tsx:688`) *before* calling `disconnect()`, so a synchronous `onDisconnected`
  short-circuits on `isCurrentClient()` and never fires the reconnect trigger -- which is why the
  `VoiceCallSupersededError` branch (`VoiceOrb.tsx:1158-1166`) can safely lower `reconnectingRef`
  ahead of its teardown. On the ordinary exhaustion path, still lower `reconnectingRef` only after
  `disconnectClientOnly()` and `endCallResources()` have both run; the two guards are
  belt-and-braces, not a single rule.
- Repeated `voice.session.start` calls at sub-second intervals are a UI-side storm signature,
  not a gateway fault. Check the guard ordering in `recoverCall` first, then the shared window
  and attempt ceiling.
- A voice-bot image that lags the gateway's credential contract presents as a network problem:
  sockets accept, then the pipeline dies immediately. Confirm the deployed voice-bot version
  (and that it resolves credential IDs rather than expecting raw provider keys) before chasing
  reconnect logic.
- Call-active state lives in both the orb phase and the global single-owner store (`ui/src/contexts/VoiceSessionContext.tsx`). The teardown consolidation this entry once listed as future work shipped on 2026-07-15. Both voice UIs (`VoiceOrb.tsx` and `ui/src/pages/Voice.tsx`) now route every ending through one finaliser (`endCallResources`), covering prepare failures, voice-bot start failures, WebSocket failures, terminal errors, reconnect exhaustion, assistant hang-up, user hang-up, and component unmount. Each start also carries a generation guard (`assertVoiceGeneration`) that invalidates in-flight prepare, start and WebSocket work, so a locator acquired after close is finalised rather than connected. A desync is therefore a bug to trace through the finaliser, not a reason to paper over the hangup-tag contract. Per-attempt `instanceId` locators and the gateway prepare lease belong to the runtime layer -- see an internal note, with full detail in an internal note.
- The orb makes no HTTP request to the voice-bot (#903, 2026-09-30): the runtime calls `/start` and `/end` (`voice.bot.start` and `.end`, `ui/src/gateway/voiceBotApi.ts` only calls those RPCs), and the browser opens just the `wss:` audio socket under `VOICE_BOT_PUBLIC_URL`, because a cross-origin `fetch` is refused by the UI's `connect-src` on Kubernetes. A call that ends a few hundred ms after `voice.session.start` on a UI older than v0.3.278 is that refusal, not a reconnect problem. When a start fails the orb ends the call with `voice.session.end`'s `startFailure` param and the runtime writes a typed `system-notice` ("Voice call failed to start: <reason>") into the call's chat; it no longer sends a fake operator message that started a diagnosis turn. See an internal note.

## History
- 2026-03-12: Initial implementation with CSS+Canvas, PipecatClient transport
- 2026-03-15: Added statusRight, sessionKey, agentId props; inline chat mode; session sharing (no more `:voice:` prefix); VoiceOrb enhancements (cea22f3)
- 2026-03-24: Error visibility fix -- wsClient.ts heartbeat + disconnect detection; server-initiated close surfaces errors in orb
- 2026-03-26: z-index fix -- VoiceOrb overlay raised from `z-10` to `z-40`; Composer outer wrapper gets `pointer-events: none` during voice mode. Root cause: Composer `z-30` intercepted clicks; audio-reactive scaling pushed squircle into blocked zone. `centerFooter` in Index.tsx also `z-30`.
- 2026-06-16: Recorded hangup tag compliance as the first diagnostic for stuck-orb reports.
- 2026-07-16: Added the live activity bridge -- VoiceOrb reports client-side response activity from the accepted `user-llm-text` event to `bot-stopped-speaking`, combined with `thread.isRunning` for one continuous ribbon/orb signal across the agent-to-TTS hand-off; orb enters waiting on the accepted turn; transport recovery reuses the prepared session without re-priming.
- 2026-07-16: Corrected the call-active state gotcha. The teardown consolidation it described as future work actually shipped on 2026-07-15: both voice UIs finalise every ending through `endCallResources`, and a per-start generation guard invalidates in-flight prepare/start/WebSocket work. See an internal note and an internal note.
- 2026-07-21: Reconnect storm fixed. `recoverCall` keeps the reconnect guard raised through its terminal teardown (transports that emit `onDisconnected` synchronously from `disconnect()` were restarting recovery from teardown), all consecutive reconnects share one 10-second window with a ceiling of three attempts, and both breakers reset only after 10 seconds of stable connection. The underlying instability was a stale shared voice-bot image predating Vault credential-ID resolution, fixed by `b4a69edde` (first tagged `v0.3.82`). Covered by two new cases in `ui/src/test/voice-orb-lifecycle.test.tsx`; see an internal note.
- 2026-07-24: Corrected the Architecture section, which still described a retired transport. Both voice UIs run on `WebSocketVoiceClient` (`ui/src/components/voice/wsClient.ts`), a self-contained WebSocket transport built on vendored `@pipecat-ai/websocket-transport` protobuf frames -- not the Pipecat React SDK / WebRTC (`PipecatClient`, `SmallWebRTCTransport`, `PipecatClientProvider`, `PipecatClientAudio`, `LogLevel.WARN`), which no longer exists in the code (no `@pipecat-ai` dependency in `ui/package.json`; only a stale comment at `Voice.tsx:453`), and the retired stack is now labelled as such. Also fixed the error-clearing note (`onBotReady` is not a `wsClient.ts` callback and `onBotStartedSpeaking` does not clear errors; errors clear on `onConnected` / call start, transient ones self-dismiss after 5s) and recorded that the `clientRef` nulling in `disconnectClientOnly` is the real first-line guard against synchronous `onDisconnected` re-entry.
