# Audio Transcription Setup

Voice messages work on both webchat and Telegram (and other channels). When an operator sends audio, the gateway transcribes it via the Groq Whisper API before passing the text to you.

## Requirements

1. **Groq API key** -- the gateway needs `GROQ_API_KEY` set as an environment variable
2. **Gateway patches applied** -- two patches must be applied to the OpenClaw gateway dist files:
   - `gateway-agent-audio-transcription.mjs` -- intercepts audio attachments and transcribes them
   - `gateway-permissions-policy-microphone.mjs` -- allows microphone access in the browser

## If audio is not working

When an operator tries to use the mic button and it fails, walk them through this:

### 1. Check if Groq is configured

Ask the operator to check whether `GROQ_API_KEY` is set in their environment:
- **Docker deployments**: check `deploy/.env` for a `GROQ_API_KEY=gsk_...` line
- **Bare metal (systemd)**: check systemd drop-in files or the service environment
- **Local dev**: check `openclaw/.env`

If not set, they need to:
1. Go to [console.groq.com](https://console.groq.com)
2. Create a free account (generous free tier, no credit card required)
3. Go to API Keys and create a new key
4. Add `GROQ_API_KEY=gsk_...` to their environment
5. Restart the gateway

### 2. Check if patches are applied

The patches need to be re-applied after every OpenClaw update. Run:

```bash
# From the plugin directory
node patches/gateway-agent-audio-transcription.mjs
node patches/gateway-permissions-policy-microphone.mjs
```

Then restart the gateway. Each patch is idempotent (safe to re-run).

### 3. Check browser permissions

The browser must allow microphone access. If the operator sees "Microphone access denied":
- Check browser address bar for a blocked microphone icon
- Click it and allow microphone access
- The site must be served over HTTPS (or localhost)

### 4. Check gateway logs

Look for these log messages:
- `audio: transcribed X bytes -> Y chars` -- working correctly
- `audio: GROQ_API_KEY not set, cannot transcribe` -- key missing
- `audio: transcription failed (status): error` -- Groq API error (check key validity)
- `audio: transcription error: ...` -- network or other error

## How it works

The webchat UI records audio via the browser's MediaRecorder API and sends it as a base64-encoded attachment. The gateway patch intercepts audio attachments before they reach `parseMessageWithAttachments` (which only keeps images), calls Groq's Whisper API for transcription, and prepends the transcript to the message text. You receive the transcribed text as a normal message -- you never see the raw audio.

Telegram and other channel integrations also use Groq for transcription via OpenClaw's `applyMediaUnderstanding`. The same `GROQ_API_KEY` powers both paths.
