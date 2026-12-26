# Audio Transcription Setup

Voice messages work on both webchat and Telegram (and other channels). When an operator sends audio, the gateway transcribes it before passing the text to you: with Player One Voice, the transcription Player One includes, or with a provider the operator connected on the Accounts page.

## If audio is not working

When you receive `[Audio message]` with no transcribed text, the most likely cause is that no provider that transcribes is connected. Walk the operator through this:

### 1. Connect a provider that transcribes

Transcription runs on a provider's connection, made once on the Accounts page (Admin → Accounts & Pools), and never on a key in the gateway's environment. Check which providers can transcribe with the `models` tool's `list` with `kind=transcription`, then:

1. If Player One Voice is listed and usable, it transcribes with nothing to set up.
2. Otherwise the operator connects one on the Accounts page: Groq or Deepgram (each has its own card), or OpenAI, Google, Mistral or xAI, whose chat connection transcribes too.
3. Never ask for a key in the chat, and never put one in the gateway's environment or config: it would not be used. The operator enters the key on the provider's card, or you connect it with the `providers` tool from a key the operator enters through secure capture.

The choice of provider for voice notes is on Admin > Voice > Services (What turns speech into text).

### 2. Check browser permissions

If the mic button itself fails (no recording starts), the browser is blocking microphone access:
- Check the address bar for a blocked microphone icon
- Click it and allow microphone access
- The site must be served over HTTPS (or localhost)

## How it works

You receive the transcribed text as a normal message -- you never see the raw audio. The gateway handles transcription automatically before the message reaches you, on the same provider for every channel (webchat, Telegram, etc.).
