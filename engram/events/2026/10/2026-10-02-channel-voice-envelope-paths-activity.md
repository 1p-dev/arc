> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Channel voice notes, attachment paths and preparation activity (2026-10-02)

Lane `{tgdoc2}` for orchestrator `{a80}`, on `lane/tgdoc2` from `origin/main` (`238aae5ff`). Follows [channel documents and voice notes](2026-10-01-channel-documents-and-voice-notes.md). Three operator reports from dev-host, fixed together.

## 1. A channel voice note showed the channel's envelope and `media:audio`

The bubble showed the transcript, then `[Telegram <sender> (@<handle>) id:<n> ...] media:audio`, then the player. On dev-host the stored row was one text block: a 16-character transcript, a blank line, an 88-character envelope line ending in `<media:audio>` (the web chat renders the tag without its brackets), then the manifest with origin `voice-recorder`; no `inbound-media` entry, as intended. Cause: the voice-note step (`auto-reply/reply/inbound-voice-notes.ts`) took the sender's own words from `[CommandBody, RawBody, Body]`, and for a voice note without a caption the first two are the placeholder, so it fell through to `Body`, which a channel builds with its envelope (and, in a group, the pending history) for the model's context. `extractMediaUserText` only strips a placeholder at the very start, so it kept the envelope and the placeholder. A Telegram text message never shows the envelope: its stored text is `BodyForAgent` (the sender's words), and the sender reaches the model through the request's inbound context (`openclaw.inbound_context`). Fix: the step reads the sender's words only from `BodyForAgent`, `CommandBody` and `RawBody`, sets `BodyForAgent`, and leaves `Body` as the channel built it, as for a text message. New Telegram photos and PDFs were already clean (their stored text is `BodyForAgent`); older PDF rows written before the context cut-over opened with the envelope, and the read-back now reads past it (`stripEnvelope`) before dropping the placeholder.

Rows of the bad voice shape (written between `e65ed9281` and this fix) read back by a third recorded cut-over, `voice` (`inbound-media-voice-cutover.json`, carried in backups like the others): when the row's manifest holds a transcribed recording (origin `voice-recorder`, audio) and the paragraph before the manifest is exactly an envelope (`stripEnvelope` removes one) followed only by a placeholder, that paragraph is dropped. In a group chat the old shape could also hold the pending history, which is not reshaped.

## 2. No activity while a PDF was being prepared

The web chat showed the session busy only from the run's `lifecycle:start`; for a channel message the media understanding pass, the workspace copy and a voice note's transcription happen first, so the slow part looked idle. Fix, with one owner: `getReplyFromConfig` marks the session with the existing accept marker (`gateway/accept-pending.ts`, the one every web send uses) the moment a message is accepted, under the run id the run will take (`opts.runId`), and tells the web chat through the gateway's `sessions.changed` frame and session activity (`setAcceptPendingAnnouncer`, installed by `server-chat.ts`): "accepted" is the queued state the chat already shows as active. The run's own start clears the marker under the same id and carries the indicator on. `settleInboundAccepted` runs in a `finally`, so a message that was dropped, answered without a run, queued behind another run or failed in preparation clears it, and the chat hears an end only when no run took the marker over. Heartbeats are left out. No stage label: the chat has no field for one. A web voice note's own tab shows its transcribing state already; other tabs and devices see the session busy only from the agent RPC's accept mark, which comes after the transcription.

## 3. The model was not sure where the PDF was

Dev-host's reply: "I guessed the path wrong. The upload sits under the media folder, which is an allowed location. Retrying with that." Since `tgimg` the entry named the media store's copy (`[media attached: /home/.../.1p/media/inbound/...]`) followed by the hint "Avoid absolute paths (MEDIA:/...) and ~ paths — they are blocked", while the manifest named the workspace copy. Fix:

- The entry names each file once, plainly, at its workspace path, the same kind of path a web upload gives: `Files sent with this message:` then `- report.pdf is at media/inbound/report---<id>.pdf`. Only a file that did not reach the workspace keeps the note's line. The pictures' media-store paths travel in the entry's `data.imagePaths` (`inboundImagePaths`), never in its text, so a vision model still gets the picture.
- The hint is new text scoped to sending (`INBOUND_MEDIA_SEND_BACK_HINT`, "Sending media back: ... In a MEDIA: line, absolute paths ... are blocked ... This applies only to what you send"). The old hint stays as a constant for reading old rows.
- The `pdf` and `image` tools resolve a relative path against the workspace (`resolveWorkspaceRelativeMediaPath`), as `read` does; they resolved it against the gateway's working directory, so a web upload's `attachments/...` path could not open in them either.
- A read, PDF or image call that misses a path inside `media/inbound/` or `attachments/` says where the chat's files are (`chatAttachmentLocationHint`, keyed on the path's shape).
- `inbound-attachment-paths.harness.test.ts` drives the test-harness provider through the embedded runner: the scripted model's first call reads the stated path of a channel PDF, a channel photo and a web upload, and succeeds.

Reproducing on dev-host with the fake channel was not possible: `dev-fake-channel` inbound has only `text`, `reply` and `button` kinds, no media.

## Current retrieval

- an internal note
