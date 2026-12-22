---
created: 2026-03-13
updated: 2026-11-15
---




# Voice Pipeline Architecture (Pipecat)

Voice bot in `services/voice-bot/src/voice_bot/bot.py` using Pipecat 1.16.0 (since 2026-11-15; 0.0.105 before) with WebSocket transport (`FastAPIWebsocketTransport` + `ProtobufFrameSerializer`). Every package the image installs is pinned in `services/voice-bot/requirements.txt`.

## Normal chained pipeline order

```
transport.input -> stt -> transcript_flush -> phase_processor -> user_aggregator -> message_buffer_processor -> llm -> first_token_tracker -> error_speaker -> tts -> transport.output -> assistant_aggregator -> context_reset
```

## Key design decisions

**Interrupt-to-cancel model**: user speech always wins. Pipecat's native `broadcast_interruption()` cancels in-flight LLM calls. No suppression -- previously had an InterruptionGateProcessor that suppressed interruptions during first-token latency (~13s from bootstrap processing), but this caused context accumulation and sync issues. Removed in `dc558c4`.

**Rule**: never suppress interruptions in the voice pipeline. If latency causes UX problems, solve with hold sounds or message buffering, never by blocking the user's ability to interrupt.

## OpenAI GA transcription and model ownership

Phone-call streaming in `runtime/extensions/voice-call/src/providers/stt-openai-realtime.ts` uses the GA transcription socket `/v1/realtime?intent=transcription`, bearer auth without the retired Realtime beta header, and `session.update` with `type: "transcription"`. G.711 μ-law is `audio/pcmu`; `audio/pcm` is 24kHz only. Transcript delta/completed and input-buffer events keep their existing names.

The voice-bot's Pipecat paths already spoke GA; the broken beta path was the separate phone extension. The Responses WebSocket beta is a different API and must not be removed as part of that repair. Phone extension streaming still has its own configured/environment credential path, not the ordinary voice binding.

Models and purpose defaults come from the catalogue. `voice_bot/speech_models.py` is the only fallback-id home in the Python package, parity-pinned to runtime/catalogue data. New speech, transcription, realtime-provider and supersession work belongs to the catalogue workstream (see an internal note and the `models-runbook` dev-skill); runtime and voice-bot still need a coordinated roll.

### gpt-transcribe is the OpenAI transcription default (catalogue revision 179, 2026-09-30)

`gpt-transcribe` is the OpenAI default for both `transcription` (files, voice notes) and `realtime-transcription` (live calls). `gpt-4o-mini-transcribe`, `gpt-4o-transcribe` and `whisper-1` are superseded to it (OpenAI removes them on 26 Feb 2027 and the `gpt-4o-mini-transcribe-2025-03-20` snapshot on 20 Jan 2027). The supersede rests on the withdrawal rule, not same-or-cheaper: `gpt-transcribe` is $0.0045 a minute against about $0.003 for the mini. Of OpenAI's two named replacements only `gpt-transcribe` takes server VAD (checked 2026-09-24) and serves `/audio/transcriptions`, so it is the one replacement for files, chained live calls and Fast voice. `OPENAI_STT_SERVER_VAD` in `speech_models.py` lists the ids that take server VAD, and the earlier "protocol migration, not a blind id swap" worry is settled by that list. A catalogue invariant (`curated-models.superseded.test.ts`, "defaults in the shipped catalogue") says no chat `recommended` row, no chat `defaultFor` row and no kind `defaultFor` row may carry `retiresOn`: the revision that learns of a shutdown moves the default and supersedes the old id.

The bundled `openai-whisper-api` skill keeps its name and defaults to `gpt-transcribe`. GPT Transcribe answers JSON only and takes `languages[]` in place of `language`, so `transcribe.sh` always asks for JSON, extracts `.text` with `node`, sends each `--language` as `languages[]`, uses `--form-string` for text fields (a prompt starting with `@` was read as a file) and exits 1 with OpenAI's answer when no transcript comes back. `runtime/src/canon/voice-speech-models.test.ts` pins the script's default to the catalogue's OpenAI `transcription` default and refuses any superseded id in the script or its SKILL.md. A voice note with OpenAI chosen for file transcription logs `audio: transcribed ... (provider=openai model=gpt-transcribe ...)` in the gateway journal.

### Fast voice transcription and the Pipecat patch (removed with Pipecat 1.16)

The runtime sends its OpenAI live transcription model (installation pick, else the catalogue's) as `sttModel` on a Fast voice call, and the voice-bot follows it: `openai_realtime_input_transcription_model(requested)` in `speech_models.py` keeps `requested` when `OPENAI_STT_SERVER_VAD` holds it, else returns `OPENAI_STT` (gpt-transcribe), the same rule as a chained call, so a stored gpt-4o-mini-transcribe falls back to gpt-transcribe. The canon pin requires that no separate Fast voice constant exists and that the fallback equals the live transcription default. The Realtime client-events reference lists `gpt-transcribe` among `audio.input.transcription.model` values (one schema for speech-to-speech and transcription sessions, run asynchronously through `/audio/transcriptions` on committed turns), and Pipecat 0.0.105's `InputAudioTranscription` had only `model`, `language` and `prompt`, so the voice-bot sends the singular `language` (it still does on 1.16).

What failed (2026-10-01): with gpt-transcribe, OpenAI's `session.created` and `session.updated` replies carry `languages` under `session.audio.input.transcription`. Pipecat's pydantic model has a custom `__init__(model, language, prompt)` that pydantic calls when it validates the nested reply, so the extra key raised `TypeError: InputAudioTranscription.__init__() got an unexpected keyword argument 'languages'` in `_receive_task_handler` (`pipecat/services/openai/realtime/events.py`), the receive task died, and every Fast voice call went silent about two seconds in. Chained OpenAI calls on gpt-transcribe were fine. The interim fix pinned Fast voice to gpt-4o-mini-transcribe with a tripwire test; on 2026-10-17 the operator chose to patch rather than wait, because no Pipecat release reads `languages` (pipecat-ai/pipecat#5547 is an open draft and 1.12.0 lacks it) and the mini is removed on 26 Feb 2027.

**Removed 2026-11-15 with the Pipecat 1.16 upgrade**: 1.16.0 carries #5547 and parses `languages`, `keywords` and `delay` itself, so the module, its call in `providers.py` and its test are gone; `tests/test_voice_providers.py` (`test_pipecat_reads_a_session_reply_that_carries_languages` and its neighbour) pins that Pipecat parses them. The record of the patch as it was: it was `services/voice-bot/src/voice_bot/pipecat_transcription_patch.py`: `patch_input_audio_transcription()` wraps `InputAudioTranscription.__init__` so it takes `languages`, `keywords` and `delay` (the three keys #5547 adds) and sets them aside, as pydantic does with any undeclared key; any other unexpected key still fails. A subclass would not reach it, because Pipecat builds the model itself while it parses server events. The values are not kept (Pipecat never reads the reply's transcription settings back, and the session the voice-bot sends is unchanged: `{model, language}`). `voice_bot/providers.py` calls it at import and raises `PipecatPatchTargetMoved` when `InputAudioTranscription` is gone, when `AudioInput.transcription` no longer parses into it, or when a reply carrying the three keys still fails to parse after patching (it parses one at import to prove it). On a Pipecat whose model takes the keys itself it changes nothing and logs a warning, and `tests/test_pipecat_transcription_patch.py::test_the_pinned_pipecat_still_needs_the_patch` fails: the cue to delete the module and its call (that is also a 0.0.x to 1.x jump for the voice-bot). If OpenAI's reply carries a key beyond the three, parsing fails as before and the voice-bot log names the key. Proof of a working Fast voice call: the voice-bot log shows `starting voice session ... stt=openai/gpt-transcribe` and `starting REALTIME voice session`, and after a reload the chat holds the caller's line and the reply between the call-started and call-ended markers.

Running the voice-bot tests: only `tests/test_speech_models.py` runs on a bare WSL Python (`PYTHONPATH=src python3 -m unittest tests.test_speech_models`). The Pipecat-dependent tests need a venv with the pinned Pipecat (1.16.0 since 2026-11-15): on a runner through `run-on.sh`, a scratch venv in the runner's home from `python3 -m venv` plus `pip install -r requirements.txt pytest`, run as `PYTHONPATH=src python -m pytest tests` from `services/voice-bot`, then removed; the checkout's Windows uv venv is unusable from WSL. The voice-bot has no Python CI (`voice-bot-build.yml` only builds the image on tags), so the runtime canon test is the CI-enforced pin on the Python, and the voice-bot image must be rebuilt for any Fast voice change.

## Interruption flag (cross-processor coordination)

When user interrupts, Pipecat broadcasts InterruptionFrame. The LLM receives it, cancels, and emits `LLMFullResponseEndFrame` BEFORE forwarding the InterruptionFrame. So the tracker (after LLM) sees the end frame first and would treat it as an empty response error.

Fix: `_FirstTokenGate` carries `_interruption_pending` flag. `MessageBufferProcessor` (before LLM) sets it on InterruptionFrame. `FirstTokenTrackerProcessor` (after LLM) consumes it before treating end frame as empty response.

## Custom processors

- **`_FirstTokenGate`**: tracks whether we're waiting for the LLM's first text token. Carries interruption flag for cross-processor coordination. Used for latency logging, eager context reset, and empty response detection.
- **`FirstTokenTrackerProcessor`** (after LLM): opens gate on `LLMFullResponseStartFrame`, closes on first `TextFrame`. Eagerly resets shared LLMContext after LLM captures messages. Handles empty responses (retry once, then escalate). Plays hold sound after 5s wait. Checks interruption flag before treating end frame as error.
- **`MessageBufferProcessor`** (before LLM): enriches user prompts with buffered messages from failed turns. Guards against `LLMMessagesFrame` with no user message (prevents Player One 400 error). Marks gate interruption flag on InterruptionFrame.
- **`_UserMessageBuffer`**: collects user utterances during LLM downtime. On recovery, next prompt includes all buffered context.
- **`TranscriptFlushProcessor`** (before user aggregator): monitors `TranscriptionFrame` events. After 30s of continuous speech, persists accumulated text to session history via a side-channel `max_tokens=1` LLM call through the tunnel (no pipeline interference). Shared state with `MessageBufferProcessor` via `TranscriptFlushState`. On turn end, `ContextResetProcessor` calls `on_turn_complete()` to reset flush state. Dedup: `MessageBufferProcessor` strips already-flushed text prefix from the final user message (`strip_flushed`). Safe on in-flight flush (flushed_text empty, full text goes through; minor history duplication at worst). Timer resets after each flush, so long speeches get flushed every 30s.
- **`ContextResetProcessor`** (end of pipeline): resets LLMContext to initial [system] messages after each turn. Player One owns conversation history via session key. Also calls `on_turn_complete()` on the flush processor.
- **`ErrorSpeakProcessor`**: catches ErrorFrames, speaks error phrases with cooldown. `_is_terminal()` detects ElevenLabs fatal errors ("session terminated", "too frequently", "rate limit", "connection closed") and cancels the pipeline immediately.
- **`TranscriptionTimeoutTurnStopStrategy`**: custom turn-stop strategy that ignores VAD events entirely. Watches `TranscriptionFrame` timing: 680 ms after the last final transcript, the turn ends (`TranscriptionTimeoutTurnStopStrategy(timeout=0.68)` in `services/voice-bot/src/voice_bot/bot.py`, since 2026-06-10, e8ecfdd540; it was 400 ms from 2026-04-08 and 800 ms again from 2026-04-28). Prevents background noise from delaying turns (Silero VAD conflict caused 6+ second delays).

## Empty response handling

1. First empty response: random retry phrase + automatic retry (re-sends same messages upstream). Retry guarded: skipped if message snapshot has no user message.
2. Second consecutive: "The system is no longer responding. Please try again later."
3. Third+: "Still not responding. Please try again later."

Counter does NOT reset after "no longer responding" -- subsequent failures go straight to "still not responding".

## Hold sound and send beep

`services/voice-bot/assets/hold-loop.mp3` decoded to 24kHz mono 16-bit PCM via ffmpeg at startup. After 5s of gate being open (waiting for first token), loops the sound in 20ms `OutputAudioRawFrame` chunks. Stops on first token, interruption, or response end. Path: `Path(__file__).parent.parent.parent / "assets" / "hold-loop.mp3"` (3 parents from bot.py to voice-bot/).

**Send beep** (`services/voice-bot/assets/send-beep.mp3`): plays when user message is dispatched to LLM. Triggered on `LLMContextFrame` in `MessageBufferProcessor` (not on STT finalisation -- ElevenLabs VAD commit strategy always sets `finalized=False`). Volume 30%.

**Disk caching**: both hold sound and send beep write a `.pcm` file next to the source MP3 after first decode. Subsequent process starts skip ffmpeg entirely (0ms vs 63ms). `*.pcm` in `.gitignore`.

## Interrupted-text context

`_InterruptedTextTracker` accumulates LLM TextFrame output during each response. On InterruptionFrame, saves the partial text. `MessageBufferProcessor` injects it as a system message before the next user message: `[You were interrupted while saying: "..."]`. Lets the LLM continue from where it was cut off.

## Word-level caption sync

ElevenLabs provides character-level alignment data. Pipecat converts to `TTSTextFrame` with nanosecond PTS. RTVI observer waits for frames to pass through output transport before sending to client. Client receives `onBotOutput` with `aggregated_by: "word"`. 200ms `setTimeout` delay on word display in `VoiceOrb.tsx` compensates for WebRTC audio playout buffer.

## Inline voice agent routing

VoiceOrb accepts `agentId` prop. When rendered inline in a chat, Thread passes the current `agentName` through ChatArtifactWorkspace -> Thread -> VoiceOrb. This overrides the global localStorage voice settings so the voice call routes through the agent the user is chatting with.

Normal calls route through the chat's actual agent, not an internal passthrough agent. A genuinely voice-specific route temporarily wins; otherwise the chat model remains selected, without a separate voice LLM setting. Remote live voice is an explicit distinct mode, described in an internal note.

The voice-session registry is shared state touched by RPC handlers and hooks, so it must live on `globalThis`. Module-local maps split across plugin evaluation contexts and make call context, skill loading, and model overrides disappear.

`channel-voice` loading is derived from the live voice-call registry, not a persisted `loadedSkills` pin. `resolveSkillVisibility` checks the live registry each turn and force-loads the skill for an ordinary chained call, excluding active remote live voice. The latter uses persistent `channel-remote-live-voice` attribution because its transcript outlives the call. Persisted pins were removed from the current design because the session store moved to SQLite and the old file-backed pin path wrote into the void.

The model still relies on in-stream lifecycle markers to decide whether the voice speech rules currently apply. A restarted call on the same chat must write a fresh "Voice call started" marker after the prior "Voice call ended" marker. Because call ids are stable for a chat session, marker idempotency must use a fresh per-call `instanceId` for genuine new calls while preserving the same instance across reconnects. The typed prime turn below is how that start marker now reaches the transcript. See also an internal note and [[voice-orb-ui]].

## Live voice start protocol (typed prime)

Live voice now starts from one typed `mode-change` system entry plus one hidden provider turn, not from a background warm-up agent run. This replaced two failed extremes: the old synthetic `[[oc:voice-warmup]]` user directive that exposed a visible `Ready` reply, and the later attempt (commit `21e42d199`) to start a call with no model turn at all. Full analysis is in an internal note; the durable rules follow.

**Start and prime.** `voice.session.start` (`runtime/src/gateway/server-methods/voice.ts`) registers the live call and no longer dispatches an agent run. New UI clients pass `deferPrime: true`; compatibility start paths prime immediately. On a new chat the UI applies pending session model and effort settings before calling `voice.session.prime`; existing chats prime immediately after preparation. Both await the prime before starting voice-bot or opening audio. The prime appends the typed start entry through the live embedded `SessionManager`, mirrors it into agent state, then calls `agent.continue()` with no synthetic user message. That entry is simultaneously the durable `Voice call started` card, the model's instruction that live voice is active, and the input that creates a fresh transcript. It states that `channel-voice` is already loaded and the caller has not spoken, and forbids a greeting, tools and a user-visible reply. The active-call registry remains the source that force-loads `channel-voice` on real call turns. Both entry and run reuse the call attempt's `instanceId` for idempotency, so a reconnect may re-request the same prime but only the first request calls the provider, while a later genuine call gets a new instance and primes once. Typed internal turns run only in the embedded agent runtime and disable all tools (client, MCP, LSP); CLI and ACP paths reject them. Player One accepts an idempotent `inputSystemEntry` as trusted internal-turn input and can persist an assistant result while suppressing its display.

**Why the transcript must exist first.** A new chat has no transcript before its first turn, so a start marker appended directly is a silent no-op. The removed no-warm-up attempt retried that direct append after 3s and 10s; if the caller spoke after the retry window no start entry was ever written, and the start/end card renderer showed nothing because its feeding records were missing (the renderer itself was never removed). The typed prime turn creates the transcript so the start marker and its hidden preparation reply always land.

**Hidden assistant continuity.** The provider still completes the typed input with an assistant record. It must stay in the raw transcript and model history so the next user turn has a legal alternating conversation, but it is tagged `openclawDisplay.hidden` and never shown. Hidden output is suppressed from assistant stream events, partial replies, result payloads, transcript broadcasts, `chat.history` and sidebar previews, and the private display metadata is stripped before history is sent back to a provider. Suppression is deterministic rather than relying on the model obeying `NO_REPLY` or returning empty text. See an internal note.

**End protocol and ordering.** Ending a call clears the live registry synchronously so subsequent turns stop force-loading `channel-voice`. The durable end entry is then enqueued on the same session lane via `appendSystemEntryInSessionLane`, the asynchronous plugin SDK writer for external lifecycle events that must follow active session work. This makes the end marker follow any active speech turn on the same transcript branch instead of racing a second `SessionManager`. The previous direct writer could open a second `SessionManager` while a caller turn still owned the lane and append a sibling leaf, leaving the end marker off the active chain even though it existed on disk, which is why unusual or failed endings sometimes left the agent believing voice mode was still active. Code already inside a session lane must keep using the direct writer to avoid deadlock. Calls that fail before a transcript exists retry the append; an active replacement call cancels stale retries.

**Display roll-up.** Start and end entries share `voice:call-state` with `modelContextLimit: 1`; legacy `voice:call-started` and `voice:call-ended` keys alias into that group. Since August 27 the limit is display metadata, not model-history pruning: it does not make the model receive only the newest state. Durable history stays append-only. See an internal note.

**Routing state (per-run, not per-key).** Session-key derivation now treats `:voice:` only as stable scope, not as proof of an active call. Previously any key containing `:voice:` permanently set `surface: voice` and `voiceMode: true` after hang-up, let voice routing override a later chat model selection, and made the model picker appear ineffective in those sessions. The voice HTTP tunnel and the typed prime now pass `{ surface: "voice", voiceMode: true }` explicitly only while a call is live; a post-call turn carries neither flag and uses the session's current chat model normally. See [[surface-presence]] and an internal note.

**Prime runtime candidate retention.** The plugin is evaluated in gateway-bound and hook-only contexts, and voice session state lives on `globalThis`. It previously held only one prime callback, so a later hook-only evaluation could overwrite the usable gateway callback with an unavailable runtime, producing intermittent `Plugin runtime subagent methods are only available during a gateway request.` rejections in zero milliseconds and transcripts with end entries but no matching start. `configureVoicePrimeRuntime` now retains runtime candidates: priming tries the newest candidates, discards only known unavailable-runtime failures, and falls back to the gateway-bound candidate. A working candidate becomes the preferred singleton until another context registers, so ordinary calls keep the fast path.

**Operator decisions.**
- The caller may wait for the hidden preparation turn before speaking. Do not add
  supersession logic that cancels it in favour of early STT; preparing the agent before audio connects is the purpose of the turn.
- ElevenLabs remains the recommended live-voice provider. GitHub issue #147 closed
  with the note that provider setup and error-handling changes shipped in `0.3.76`; OpenAI/GPT live voice had not been tested at closure.
- Follow-up (kept as a separate change after the lifecycle batch): make model
  selection lifecycle-aware. At call start, voice routing should ignore the model stored on the chat and make the normal automatic voice-model swap; if the user changes model after the call has started, that selection takes over for subsequent voice turns; a later genuine call resets to automatic voice routing.

Tests: `tests/unit/voice-rpc.test.ts` proves fresh starts and live reconnects never invoke the subagent runtime while retaining lifecycle-marker retries. Supporting suites: plugin voice RPC and ended-marker (14), Player One system-entry/hidden-transcript/history/preview/roll-up/lane (81), Model Router (32), gateway routing/handler/plugin-runtime (51), UI voice lifecycle (11, covering new-chat settings before prime, existing-chat prime before voice-bot, and idempotent reconnect prime).

## Voice session auth (gateway plugin)

Voice bot authenticates to the gateway plugin with `Authorization: Bearer {token}` using `VOICE_CHAT_API_KEY` / `OPENCLAW_GATEWAY_TOKEN` (frozen at startup). Gateway compares via timing-safe comparison. Who may act for a runtime on the shared voice-bot is a separate, stricter check since 2026-10-16: the tunnel is accepted only with a credential-derived `gatewayId` and every `/start` carries a signature from the connected tunnel (`voiceTokenV2`); see an internal note.

Historical gotcha (pre-tunnel): the UI pre-created voice sessions via the gateway directly (`preparedSession: true`), so the voice bot never called `start` -- only `end`, over `/__jobs__/voice-session/end`, where a token mismatch showed up only as a 401. That route was removed on 2026-10-16; the voice-bot reaches the runtime only through its tunnel now.

## Startup warmup

`app.py` uses a lifespan `_warmup()` that runs in a thread executor before accepting requests:

1. **Deferred bot import**: `bot.py` is not imported at module level -- avoids blocking uvicorn health checks while pipecat/onnxruntime/numpy load.
2. **Hold sound pre-decode**: `_decode_hold_sound()` result cached in module-level globals (`_hold_sound_cache`/`_hold_sound_loaded`). ffmpeg runs once at warmup; all sessions reuse the cached PCM bytes.
3. **Silero VAD pre-load** (removed 2026-11-15): the user aggregator runs no Silero VAD since the Pipecat 1.16 upgrade (see VAD configuration), so warmup no longer loads it.

## Context management

Player One owns conversation history via session key. Voice bot sends only `[system, user]` per turn. Eager context reset in `FirstTokenTrackerProcessor` on `LLMFullResponseStartFrame` prevents stale turn accumulation. `ContextResetProcessor` at pipeline end provides backup reset on turn end and interruption.

## GuardedElevenLabsTTSService

`services/voice-bot/src/voice_bot/providers.py` -- subclasses `ElevenLabsTTSService` to prevent ElevenLabs "Maximum simultaneous contexts" (5 limit) error during rapid interruptions.

**Flush-on-interrupt model** (2026-04-01): on interruption, the context is _flushed_ (audio stops immediately) but `close_context` is deferred until the next `run_tts` call. This keeps the active context count at 1--2 instead of spiking. The old close-on-interrupt approach created a race where the server was still freeing the old context while a new one was opening.

- `on_audio_context_interrupted` sends `{"flush": true}` instead of `{"close_context": true}`
- `run_tts` closes the deferred context right before opening the new one
- 200ms debounce window suppresses redundant flushes from back-to-back VAD triggers
- Reconnect guard retained as last-resort safety net (4+ closes in 12s)

**Stale pending close fix** (2026-04-08): the flush-on-interrupt model had a leak when `run_tts` never fired between interruptions. `_pending_close_ctx` was a single string -- multiple rapid interruptions overwrote it, leaking the old context. Fix: close existing pending context immediately on new interrupt. Added `_interrupts_since_tts` counter that forces WS reconnect after 3 consecutive interrupts without a `run_tts` call.

**Clean-close reconnect race (2026-07-15)**: ordinary barge-in repeatedly surfaced `Unknown error ... 1000 (OK)` to the caller. The guard recycled the connection through Pipecat's low-level `_disconnect_websocket()` / `_connect_websocket()` directly. Those methods do not set the intentional-disconnect flag or cancel the receive and keepalive tasks, so Pipecat raced its own automatic reconnect against the guard's reconnect and the loser emitted a non-fatal `sent 1000 (OK)` ErrorFrame that the error processor forwarded to the UI. The two-part connection greeting made the latent bug easy to trigger: those startup cues consume TTS contexts before the first conversational reply, so normal caller speech interrupting a cue hit the three-context guard threshold and forced a guarded close. Fix: recycle through the complete `_disconnect()` / `_connect()` service lifecycle; clear the local context counters on every recycle because a fresh WebSocket has no live server contexts; and defensively suppress non-fatal ErrorFrames that report a locally-sent close code `1000 (OK)`. Genuine provider, authentication, quota, network and fatal errors are unchanged, and barge-in itself remains fully supported. 50 voice-bot unit tests pass, with regression coverage for full-lifecycle recycling and both observed clean-close variants (a returned `1000 (OK)` frame and no returned frame). Full detail in an internal note.

## VAD configuration

Two VAD layers with distinct roles:
- **Silero VAD** (local): removed 2026-11-15 with the Pipecat 1.16 upgrade. It drove no turn start, stop or interruption here, and Pipecat 1.x never ends a turn while the aggregator's VAD hears sound and clears a stop decision when it hears more, which would bring back the noise delays the transcription timeout fixed. The operator kept the removal for now (2026-11-15). On 0.0.105 it ran with `confidence=0.85`, `min_volume=0.8`.
- **ElevenLabs VAD** (server-side): drives transcription commit. `tag_audio_events=False` is passed to the realtime STT, but Pipecat has never forwarded it, so it suppresses nothing (found 2026-11-15; not caused by the upgrade). Current tuning uses a high speech threshold to reject ambient noise and a shorter minimum speech duration so quick commands can still commit: `vad_threshold=0.85`, `min_speech_duration_ms=200`, `vad_silence_threshold_secs=1.02`, `min_silence_duration_ms=425`.

Turn start: `TranscriptionUserTurnStartStrategy` (starts when actual words appear, not on VAD). Turn stop: `TranscriptionTimeoutTurnStopStrategy` (680 ms after the last final transcript since 2026-06-10; 400 ms from 2026-04-08, 800 ms before that and again from 2026-04-28). Combined with reduced ElevenLabs silence threshold (1.5s -> 0.8s), total turn-stop latency dropped from ~2.3s to ~1.2s.

Previous `SpeechTimeoutUserTurnStopStrategy` + `VADUserTurnStartStrategy` caused 6+ second delays when background noise repeatedly triggered Silero, cancelling the turn-stop timeout.

Threshold and minimum duration are separate levers. Threshold filters ambient noise; minimum speech duration determines whether short real utterances such as "hang up" commit. Raising only the threshold can make short commands sit as interim text unless minimum speech duration is lowered too.

## Say Blocks And Hangup Tags

`[[e:say]] ... [[/e:say]]` content is the only text sent to TTS. The say filter emits `AggregatedTextFrame` sentence chunks so TTS speaks as each sentence is complete rather than waiting until the whole LLM turn ends.

**Display strips every bracket tag; the bot needs the unstripped text.** The thread's visible `[[e:say]]` quote runs `stripVoiceControlTagsForDisplay` (`ui/src/components/assistant-ui/thread/parsing.ts:335`, regex `VOICE_CONTROL_TAG_RE` at `:331`) to remove square-bracket controls such as `[speed: 1.1]`, `[hangup]`, `[short pause]` and `[whispers]`, so the reader sees only the spoken words. That strip is display-only: it is called from `VoiceQuote` (`ui/src/components/assistant-ui/thread/smart-text.tsx:25`) and nowhere else. The original unstripped response still reaches the voice-bot, which needs all three classes of tag.

Three classes, consumed at different stages -- do not conflate them. The bot pipeline is `llm -> speed_processor -> hangup_processor -> first_token_tracker -> say_filter -> tts` (`services/voice-bot/src/voice_bot/bot.py:1860-1879`), so two of the classes never reach TTS at all:

- **Bot-consumed command tags.** `SpeedCommandProcessor` (`bot.py:1330`,
  `_SPEED_TAG_RE` at `:1327`) strips `[speed: X.X]` and converts it into a `TTSUpdateSettingsFrame`, persisted via `update_voice_config`. `HangupCommandProcessor` (`bot.py:1589`, `_HANGUP_TAG_RE` at `:1586`) strips `[hangup]` and arms the hangup. Both run **before** the say filter.
- **Provider-native speech controls.** `[short pause]`, `[whispers]` and friends
  are not stripped by the bot; `SayFilterProcessor` (`bot.py:1404`) forwards say-block inner text and they reach TTS intact, where the provider interprets them.

The display strip and the bot's two targeted strips look like duplicate logic but serve opposite ends, so the asymmetry must be preserved deliberately. Moving the display strip upstream, or adding a *broad* all-brackets strip in the bot (it already has the two targeted ones above), would silence provider speech controls; dropping the display strip would leak raw control tags into the thread. Equally, do not delete `SpeedCommandProcessor` on the assumption the provider handles `[speed:]` natively -- it does not, and speed control plus its persistence would silently break. A control-only quote renders nothing at all -- `VoiceQuote` returns null on empty display text rather than an empty box. Regression cover: `ui/src/test/voice-say-display.test.tsx`. See [[chat-synthetic-message-cards]] and an internal note.

The final guard is: never hand TTS a chunk with no letters or digits. A stored transcript can be clean while the live delta stream contains a marker fragment; when TTS speaks junk, inspect what the processor received rather than fuzzing only stored content.

The `[hangup]` path is correct when the model emits the tag: the voice bot sends an intentional hangup notice, the browser marks the close intentional, and the orb unmounts. If the model merely says goodbye without emitting `[hangup]`, the call correctly stays open. Treat that as model compliance, not a UI teardown bug; use a model that reliably follows the voice skill's structured output.

## Composer streaming chunks (2026-04-15)

The chat composer mic gained opt-in streaming mode:

- `useAudioRecorder.start({ chunkMs, onChunk, vadThreshold })` records
  continuously and cycles MediaRecorder on the same stream.
- `AudioRecordingContext.sendAudioChunk(blob, meta)` sends each completed chunk
  as its own audio message without progress-bar churn.
- RMS-gate VAD uses the existing AnalyserNode with `fftSize = 2048`, requires
  at least 6 voiced frames per chunk, and defaults to threshold `0.05`.
- Settings > Voice > Advanced stores streaming, chunk duration, VAD toggle, and
  threshold in `aa:voice-settings`.

Known gap: near-silent chunks can still produce Whisper hallucinations such as short filler words. A server-side hallucination filter belongs in Player One audio preflight.

Browser mic streaming should batch small render quanta before forwarding to realtime STT. One WebSocket message per audio worklet quantum can exceed provider send-rate expectations. Also send browser-visible keepalive frames during quiet calls; protocol pings do not reach browser JavaScript and will not feed the client heartbeat.

## Session lifecycle (lingering session prevention)

When a new session starts for the same session key, the old pipeline cancellation is awaited (up to 3s) before returning. Prevents two sessions sending audio to ElevenLabs simultaneously (triggers rate limit).

Voice session preparation must create the transcript before the caller speaks. System entries no-op on a session with no transcript, so a start marker appended directly to a fresh chat is silently lost. The current design does this with a typed prime turn (see Live voice start protocol above), not a background warm-up agent run with a synthetic user directive: the prime creates the transcript, loads `channel-voice`, and lets the provider prompt cache warm on the caller's first utterance. Delayed lifecycle-entry retries remain for short calls but only re-append the system entry after confirming the same call instance is still active, so a short or replaced call cannot write a late start marker after its end.

Continuation cycles after `tools_load` must stay inside the voice response stream. If a run ends and an auto-continuation produces the actual reply, the voice transport must adopt the continuation into the same SSE stream or the caller hears silence.

Terminal call failures and the `[hangup]` tag both need an intentional browser close notice before pipeline cancellation; otherwise the browser treats the close as a connection loss and reconnects into a dead session.

Use `[e:INSTRUCTIONS] ... [/e:INSTRUCTIONS]` inside operator-visible system entries when model-facing directives should be forwarded but hidden from the UI.

## History
- 2026-03-24: Added startup warmup (deferred import, hold sound cache, Silero pre-load)
- 2026-03-26: GuardedElevenLabsTTSService for ElevenLabs context limit during rapid interruptions
- 2026-03-26: Two-VAD conflict fix (TranscriptionTimeoutTurnStopStrategy replaces SpeechTimeout); send beep moved to LLMContextFrame; PCM disk caching; terminal error detection; session overlap prevention; noise filter improvements
- 2026-04-01: Flush-on-interrupt model replaces close-on-interrupt; 200ms debounce for rapid interruptions; deferred close_context moved to run_tts; STT throttle errors no longer terminal (self-heal via Pipecat reconnect); raised STT thresholds (vad_threshold 0.65, min_speech 500ms) to reduce hallucinations; 100ms jitter buffer in PlayProcessor; auto-reconnect on WS drop (single retry); VoiceOrb error auto-dismiss (5s)
- 2026-04-08: Fixed deferred close overwrite (stale pending close leak); added _interrupts_since_tts counter with WS reconnect at threshold 3
- 2026-04-08: Turn-stop latency fix (2.3s -> 1.2s): ElevenLabs vad_silence_threshold 1.5->0.8, vad_threshold 0.65->0.7, min_silence_duration 700->500, TranscriptionTimeout 0.8->0.4; TranscriptFlushProcessor added (30s continuous speech -> side-channel persist)
- 2026-04-15: Composer mic streaming mode and client-side RMS-gate VAD added.
- 2026-06-10: Added chat-agent voice routing, globalThis registry rule,
  in-stream channel-voice loading, warm-up lifecycle entries, continuation-aware voice streams, hangup/failure close semantics, hidden model-facing instruction blocks, short-command STT gate, batched mic frames, and browser-visible keepalive rules.
- 2026-06-16: Replaced in-stream voice skill loading with `loadedSkills` pinning,
  updated VAD tuning, added sentence-streaming say-block rules, and recorded that missing hangup is model compliance rather than UI teardown.
- 2026-06-17: Superseded the `loadedSkills` pin note with live-registry
  force-loading and added the per-call `instanceId` lifecycle-marker dedupe fix.
- 2026-07-16: Folded the 15 July live-voice lifecycle work. Added the typed
  `mode-change` start prime (one hidden `openclawDisplay.hidden` provider turn that creates the transcript before audio), which supersedes both the synthetic `[[oc:voice-warmup]]` `Ready` reply and the later no-model-turn attempt; reconciled the stale background-warm-up paragraph. Recorded `appendSystemEntryInSessionLane` end-marker ordering, the `voice:call-state` roll-up limit of one with legacy `voice:call-started`/`voice:call-ended` aliasing, per-run `surface`/`voiceMode` routing (`:voice:` is stable scope only), and `configureVoicePrimeRuntime` runtime-candidate retention. Added the GuardedElevenLabsTTSService clean-close reconnect-race fix (full `_disconnect()`/`_connect()` recycle, context-counter clear, `1000 (OK)` ErrorFrame suppression). Captured operator decisions on hidden-prep-turn precedence, ElevenLabs as the recommended provider (issue #147, `0.3.76`), and the pending lifecycle-aware model-selection follow-up. Cross-linked an internal note, an internal note, [[surface-presence]], an internal note and [[voice-orb-ui]]. Also recorded the say-block display/transport asymmetry: `stripVoiceControlTagsForDisplay` removes square-bracket speech controls from the thread's voice quote only, while the voice-bot's `SayFilterProcessor` still receives the unstripped response, so provider speech controls keep working. Cross-linked [[chat-synthetic-message-cards]].
- 2026-09-30 to 2026-10-17: `gpt-transcribe` became the OpenAI transcription default (catalogue revision 179, #819); Fast voice went silent on it because Pipecat 0.0.105 cannot parse `languages`; fixed by the voice-bot's Pipecat patch (see "Fast voice transcription and the Pipecat patch"). The runtime now starts and ends calls on the voice-bot (an internal note).
- 2026-11-15: Voice-bot upgraded from Pipecat 0.0.105 to 1.16.0 with no feature change, every package pinned; the transcription patch, the aggregator's Silero VAD and the NLTK step went; the voice-bot's half of Fast voice tools (`fast_voice_tools.py`) followed. Full record in the inbox note an internal note.

## August 2026 voice routing and capture

Spoken turns enter through the voice-bot's OpenAI-compatible client. Internal callers that want routing to decide send an unqualified `agent:<id>` model and `x-player-one-routing-surface: voice`; a provider-qualified model is an explicit override. A real per-call voice-model pin still wins.

Calls and audio notes share one microphone preference. Chrome's synthetic default row is mapped to the real input by `groupId`; unsupported browsers keep the working capture rather than guess. Calls replace only their Web Audio source, and recordings always target a `MediaStreamAudioDestinationNode`, so a device switch preserves the call or take. See an internal note.
