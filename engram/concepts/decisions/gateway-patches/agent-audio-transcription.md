# agent-audio-transcription

- **Source**: `src/gateway/server-methods/agent.ts`, `src/gateway/server-methods/agent-audio-transcription.ts`
- **Was**: `gateway-agent-audio-transcription.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Adds audio transcription to the agent RPC handler, enabling voice recording in the webchat UI.

## Why

Player One has two inbound message paths with different media handling:

1. **Channel path** (Telegram, Discord, etc.): Downloads media to disk, sets `MsgContext.MediaPaths`, calls `applyMediaUnderstanding` which transcribes audio via configured providers (Groq Whisper, Deepgram, etc.).
2. **Agent RPC path** (webchat UI): Passes attachments through `parseMessageWithAttachments` which only keeps `image/*` MIME types and silently drops everything else, including audio.

There is no way to send audio through the agent RPC path -- it is discarded before the agent ever sees it.

## What it patches

`dist/gateway-cli-*.js` (the bundle containing the `agent` RPC handler). Injects an audio transcription block before the call to `parseMessageWithAttachments`:

1. Separates audio attachments (`audio/*` MIME type) from non-audio attachments
2. For each audio attachment, decodes base64 to a Buffer and sends it to the Groq Whisper API (`whisper-large-v3-turbo`) for transcription
3. Prepends the transcript text to the message body (stripping the `[Audio message]` placeholder the UI sends)
4. Passes only non-audio attachments to `parseMessageWithAttachments` (images continue to work as before)

## Dependencies

Requires `GROQ_API_KEY` in `env.vars` (already configured). Falls back gracefully -- if the key is missing or transcription fails, audio is silently dropped (same as current behaviour).

## Idempotent

Yes. Checks for sentinel comment.

## Remove when

Upstream openclaw handles audio in the agent RPC path, either by routing audio attachments through `applyMediaUnderstanding` or by adding audio support to `parseMessageWithAttachments`. Check: `grep -n 'audio' runtime/src/gateway/chat-attachments.ts` for non-image support.
