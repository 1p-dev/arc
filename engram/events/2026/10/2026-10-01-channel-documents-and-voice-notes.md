> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Channel documents and voice notes: the sender's message holds only what they sent (2026-10-01)

Lane `{tgdoc}` for orchestrator `{a80}`, on `lane/tgdoc` from `origin/main` (`c5d2d6c4b`). Follows an internal note.

## Operator report and cause

"I sent a message in Telegram to Dev-host and it dumped the text of the PDF in the chat." The media understanding pass (`media-understanding/apply.ts`) appended a document's extracted text to `ctx.Body` as `<file name=... mime=...>` blocks (`renderFileContextBlock`), so the transcript stored it as the sender's words. The PDF itself was attached: on dev-host the operator's row held one text block (5,297 characters) with one `application/pdf` file block and a manifest naming the PDF, preceded by an `inbound-media` entry. Image and video descriptions went the same way (`[Image]` / `Description:` sections replacing the body), and voice notes were transcribed by the same pass into `[Audio]` / `Transcript:` sections, not by the web chat's voice-note step. A message that was only a file also kept the channel's placeholder (`<media:audio>`, `<media:document>`) as its text: on dev-host a new Telegram voice note showed an audio player under the text `<media:audio>` and no transcript.

## Fix

- **What the pass makes of the files is model-only.** On an inbound reply turn (`applyMediaUnderstanding({ inboundTurn: true })`, from `get-reply.ts`) descriptions and document blocks are recorded on `ctx.InboundMediaContext` and travel in the message's `inbound-media` entry after the note, exactly the text that used to follow the sender's words (minus the `User text:` copy of their caption, which stays in their message). The ACP path keeps folding them into the body.
- **Documents** are in the manifest as before (copied into `media/inbound/`), so the bubble shows the caption and a file chip that opens the PDF.
- **Described pictures** (a model without vision) stay out of the manifest, as they stay out of the note, so the picture is not handed back to a model that cannot use it; the bubble shows the caption only.
- **The channel placeholder goes** whenever the manifest carries the file (`extractMediaUserText`, the reader the pass already used).
- **Voice notes go through the web chat's voice-note step** (operator ruling, 2026-10-01: "a Telegram voice note should have gone through the same channel as a regular voice note"; "transcribed immediately like my regular voice notes"). `transcribeInboundVoiceNotes` (`auto-reply/reply/inbound-voice-notes.ts`) runs as the message arrives, right after the workspace import and before the session or the turn read the message, and calls `transcribeAudioAttachments` (`gateway/server-methods/agent-audio-transcription.ts`), the step a web voice note takes: the same transcriber chain and fallbacks (`resolveRecordingTranscribers`), the same language hint. The message becomes the web voice note's shape: the transcript, then the caption if any, and the recording in the manifest with origin `voice-recorder`; the note leaves it out (`ctx.TranscribedVoiceNoteIndexes`), as a web voice note has none. The transcript is also `CommandBody`, so a spoken message is read for commands as before, and the transcript echo (`tools.media.audio.echoTranscript`) still runs. Media understanding no longer transcribes audio on this path; the ACP path still uses its own audio transcription, so that code stays.
- **A voice note that cannot be transcribed** (no transcriber, unsupported codec, over the direct step's size) stays an ordinary audio attachment the note names; nothing is invented. Telegram's Bot API does not hand a bot files over 20 MB, so the web chat's segmented path for long recordings is not needed for Telegram; channels that can deliver longer recordings would need it.
- `importInboundMedia` returns each file's `MediaPaths` index and the workspace root; `resolveSessionStateKey` is exported so the import and the voice-note step resolve the session as `initSessionState` will.

## Rows already on disk

A second cut-over, `context` (`<stateDir>/inbound-media-context-cutover.json`), is recorded at boot beside the note's. For a person's row stored before it, the read-back (`gateway/chat-sanitize.ts`) drops trailing `<file>` blocks that name one of the row's own files (by stored file name, from its note or from a manifest whose entries are all `media/inbound/<stored name>`), and a leading channel placeholder. `readTrailingFileContextBlocks` (`media/file-context.ts`) reads the blocks exactly as `renderFileContextBlock` writes them. On dev-host that covers three PDF rows (two with the note in front, one with a manifest), the old voice notes' `<media:audio>` text, and the new voice note row stored as `<media:audio>` plus its manifest. Two rows with `[Audio]` transcripts from the media understanding pass are left as stored: they carry no reference to the recording, and the text already reads as a labelled transcript. No image-description rows exist on dev-host.

## Open

- Every channel audio attachment is treated as a voice note, as every channel audio was transcribed before; a web paperclip audio file is not transcribed. Telegram distinguishes voice notes from audio files and could mark them if the operator wants files left alone.
- The memory policy of `inbound-media` is `omit`, so a document's text and a picture's description no longer reach memory through the sender's message.

## Current retrieval

- an internal note
