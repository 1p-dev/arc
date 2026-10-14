# Voice smoke

One live voice call on a tenant, unattended, with a verdict. It signs a headless Chromium in to the tenant's web UI, starts a call from a new chat's composer, speaks a short request into a fake microphone, listens for the bot's answer, hangs up, and prints a PASS / FAIL / NOT RUN table. It exits 1 on any FAIL.

It exists for the shakedown rule that every shakedown includes one live voice call on a Kubernetes tenant. Only the Kubernetes UI container serves the real Content-Security-Policy, so a call on a bare-metal host proves nothing about it: [#903](https://github.com/agency-agent/agency-agent/issues/903) blocked every Kubernetes call for two weeks while calls elsewhere worked.

## Running it

```bash
node --env-file=<private env file> scripts/voice-smoke/voice-smoke.mjs
```

The env file lives under `.local/` and sets `VOICE_SMOKE_HOST` (the tenant host) and `VOICE_SMOKE_GATEWAY_TOKEN_FILE` (a file holding that tenant's runtime token). Both can be given as `--host` and `--gateway-token-file` instead. Playwright is resolved from `ui/node_modules`, so a lane worktree needs that link from the main checkout. A run takes about a minute.

`--no-call` signs in, checks that the fake microphone plays the request and that the call button is there, and stops without calling (exit 2). Use it to check the rig for free. `--verbose` adds the call's timeline by half second: levels on the wire, at the page's playback and at its microphone, and the voice-bot's event types. `--help` lists the rest.

## Sign-in

The browser profile (default `~/.local/state/player-one-voice-smoke/<host>`, created mode 700) holds a paired device of the tenant's web UI, so a signed-in profile needs no credential. When it is not signed in, the script mints one single-use bootstrap token with `POST /__jobs__/device-bootstrap/issue`, which accepts only the runtime token, puts it in the UI's connection settings and reloads. The UI redeems it, the runtime auto-approves the pairing, and the profile keeps the device token it is given. That is one `player-one-control-ui` operator row on the tenant's Devices page, reused by every later run. It is the same route as `scripts/probes/debug/render-control-ui.mjs`, and the reasoning is in `planning/testing/browser-route-for-ui-verification.md`.

Before the token is sent, the script asks the same route without it and requires the runtime's 401 `unauthorized` answer, so a mistyped host is never handed the token. Redirects are refused. The profile is a credential: if it leaks, revoke its row on the Devices page. Deleting the profile and running again pairs a second device, so revoke the old row first.

## The arms

| Arm | PASS needs |
|---|---|
| sign-in | The UI's own runtime client reaches `connected`. |
| agent setup | The click that is measured placed a call. An agent nobody has called yet answers its first clicks with turns instead (see below); the run lets each finish and clicks again from a new chat, at most three times, and FAILs naming the turn that did not finish. |
| request spoken | At least 1 s of the request audible at the page's microphone. |
| a. voice URL | The URL flips to `/chat/agent/<agent>/voice/<uuid>`. |
| b. CSP and network | The voice socket carried traffic, and no CSP violation under `connect-src`, nothing refused on the voice host, and no blocked request. The served `connect-src` is quoted either way. |
| c. bot spoke back | Inside the bot's own speech windows (from its `bot-tts-started` to `bot-tts-stopped` events, plus 1.5 s to play out) after the caller's turn was accepted, at least 0.3 s audible (-40 dBFS or more) at an AnalyserNode on the page's playback worklet, and at least one word reported by the bot. |
| d. transcript turns | `chat.history.page` for the call's session holds a spoken user turn and an assistant turn with words after it. |
| e. hang-up | After End: the voice socket closes, the End button goes, and `voice.session.get` moves from live to `voice_session_not_found`. |

An agent nobody has called yet does not place a call on its first click. With no voice assigned, the button sends a chat message that has the agent pick one; on a brand-new agent that first message runs the agent's first-run (hatch) turn whatever it says. On mai a new agent took three clicks, and before the script knew this it reported "voice.session.start never answered". It now watches the agent's run lifecycle on the runtime socket (run ids, sessions and times only), waits for each such turn to end, opens a new chat and clicks again. The turns stay in the agent's chat list beside the call and cost one agent turn each.

Every verdict needs something to be present, not only something to be absent. Every NOT RUN names its reason, for example "no live call to hang up (the page ended the call 0.6 s after the click)".

The call's socket is recognised by its own path, the voice-bot's `/ws/<id>` under its public URL: on the cluster's voice host on Kubernetes, on the tenant's own host on a bare-metal host such as mai. Every other socket on the tenant host is the runtime socket, which is `/ws` on Kubernetes and the bare origin on a bare-metal host. The script runs on a bare-metal host too, but only a Kubernetes tenant proves arm b.

Arm c measures inside speech windows because the voice-bot's hold loop and send beep are as loud as its speech: energy alone passes a bot that only played its hold sound. The evidence also gives the audible time measured on the wire (the bot's PCM as it arrived, before the page played it), which separates "the bot sent nothing" from "the page did not play it". The page's timers are coarse in headless Chromium (a 50 ms interval fires every 100 to 200 ms), so each level sample counts for the real time since the one before it.

## What it prints and what it leaves

It prints arms, verdicts and evidence: URLs without their query strings, CSP directives, levels, counts and timings. It never prints a token, key, cookie or a link that carries one, since every printed string passes a redactor that also knows the secrets the run handled. It never prints conversation content either: the transcript arm counts turns inside the page and only the counts leave it.

A call that connects costs a few cents on the tenant's own providers (one short agent turn plus a few seconds of speech-to-text and text-to-speech). The call stays in the agent's chat list as the record of the run.

## Reading a FAIL

- **b fails naming `connect-src refused https://<voice host>/voice-bot/start`**: the UI build fetches the voice-bot's `/start` itself, which the served `connect-src 'self' ws: wss: blob:` refuses. That is #903; the fix has the runtime make those requests.
- **c fails with words reported but 0.0 s on the wire**: the bot's text-to-speech produced no audio. The voice-bot logs `11labs TTS: context <id> finalised with no audio` for each utterance.
- **`--bypass-csp`** tells Chromium to ignore the page's CSP, so the rest of the call can be exercised on a build the CSP breaks. Arm b is then NOT RUN and the run exits 2: it is a diagnostic, never a verdict.

## The request audio

`request.wav` is "Please say the word banana three times", 3.1 s, 16 kHz mono 16-bit PCM, spoken by the Windows speech synthesiser (voice Microsoft Hazel, en-GB, rate -1) and trimmed to the speech. It is one utterance on purpose: an earlier "Hello. Please reply with the word banana." was split by the speech-to-text into two turns at the full stop. The script adds 6 s of silence before it (`--lead`), because the fake microphone starts playing when the page opens it, before the voice socket is up, and plays it once (`%noloop`). To make another, any 16-bit PCM WAV works with `--wav`; on Windows:

```powershell
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SelectVoice("Microsoft Hazel Desktop"); $s.Rate = -1
$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile("request.wav", $f); $s.Speak("Please say the word banana three times"); $s.Dispose()
```

## Tests

The helpers that decide verdicts and redact output are in `lib.mjs`, with unit tests beside them, hostile inputs included:

```bash
node --test scripts/voice-smoke/lib.test.mjs
```
