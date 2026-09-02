# Audio Transcription Setup

Voice messages work on both webchat and Telegram (and other channels). When an operator sends audio, the gateway transcribes it via the Groq Whisper API before passing the text to you.

## If audio is not working

When you receive `[Audio message]` with no transcribed text, the most likely cause is a missing Groq API key. Walk the operator through this:

### 1. Get a Groq API key

The gateway needs `GROQ_API_KEY` set as an environment variable. If it is not set, tell the operator to:

1. Go to [console.groq.com](https://console.groq.com)
2. Create a free account (generous free tier, no credit card required)
3. Go to API Keys and create a new key
4. Give you the key (starts with `gsk_...`)

Once you have the key, add it to the gateway environment yourself and restart the gateway.

### 2. Check browser permissions

If the mic button itself fails (no recording starts), the browser is blocking microphone access:
- Check the address bar for a blocked microphone icon
- Click it and allow microphone access
- The site must be served over HTTPS (or localhost)

## How it works

You receive the transcribed text as a normal message -- you never see the raw audio. The gateway handles transcription automatically before the message reaches you. The same `GROQ_API_KEY` powers transcription on all channels (webchat, Telegram, etc.).
