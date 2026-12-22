> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The file tab edits any text file, judged by its bytes (2026-10-16)

The operator reported that the preview panel could not edit ordinary code files such as .ts and .css: "it should be able to edit any text based files".

## What was found

- The file tab (`ui/src/components/right-panel/FilePreviewPane.tsx`, mounted only in `ui/src/components/panels/PanelHost.tsx`, as a file tab and inside a Files tab) offered Edit only when the file's MIME passed a text allowlist (`isTextMime`). The MIME came from the runtime's 40-entry extension table (`MIME_BY_EXT` in `runtime/src/workspaces/files.ts`), and when that said `application/octet-stream`, from the pane's own copy of an override table plus the `mime` library.
- Every file outside both tables was neither editable nor even shown as text: the viewer got base64 and said "Binary file". That covers Dockerfile, Makefile, .gitignore, lock files, .properties, .gradle, .tf, .proto and most other config and code files with no registered MIME.
- `.mts` was worse: the pane's override table lacked it, and the `mime` library maps `.mts` (and `.ts`) to `video/mp2t`, so the tab streamed it to the video player.
- `.ts` (`application/typescript` from the runtime) and `.css` (`text/css`) did pass the allowlist. A jsdom test with the real editor confirmed Edit appears and saves for both on the old code, and dev-host's deployed bundle had the same logic. The live symptom for those two could not be reproduced: dev-host's browser sign-in is platform OIDC only, and the shared paired profile on dev-host (`<ui-fixture-profile-dir>`) now lands on the sign-in page. Re-pairing it means revoking its Devices row and minting a new one (`.local/runbooks/gateway-probes.md`), which was not done unasked.
- The Sidekick viewer window (`ui/src/pages/SidekickView.tsx`) has no editing at all; if a report comes from there, that is the reason.

## What changed

- `ui/src/lib/file-mime.ts` owns the rule: `decodeDownloadedFile(contentBase64, mimeType)` reads the bytes and returns the content, the MIME to show it by and, when the text may be edited, its `TextFileFormat`.
- Text is no NUL in the first 8000 bytes and valid UTF-8, or UTF-16 with its byte-order mark. Such a file is editable whatever the server called it, and shown as `text/plain` when its MIME was not a text one.
- A format with a viewer of its own (images, audio, video, PDF, Word, Excel, PowerPoint) keeps that viewer even when its bytes are text: an `.xls` that is really an HTML table or TSV still goes to the spreadsheet viewer, and an empty `.docx` is not editable.
- A file under a text MIME whose bytes are not clean text (an old 8-bit encoding, a stray NUL, a `.ts` that is really MPEG video) is shown as text as before, with U+FFFD for what UTF-8 cannot read, but is not editable: a save would rewrite those bytes.
- Text over `MAX_EDITABLE_TEXT_BYTES` (4 MiB) is shown read-only; the editors redraw the whole text per keystroke.
- A save writes the file back in its own format: `encodeTextFile(text, format)` keeps the encoding (UTF-8, UTF-16 LE or BE), the byte-order mark and CRLF line ends (a text box hands back LF only, so the CRs are put back). An unchanged save is byte for byte. A file with mixed line ends is saved with LF.
- The pane's duplicated `CODE_EXT_OVERRIDES`, `inferMimeType`, `isTextMime` and decoders are gone; it uses the shared ones. `jsonc` and `json5` now map to `application/json` in the shared table, as the pane's copy had them. `FileViewer`'s identical `isTextLikeMime` (and its unreachable second text branch) and the Sidekick hook's `decodeText` now use the shared helpers. `encodeTextToBase64` in `lib/file-edit.ts` is gone.
- Moving to another file in the same pane (a Files tab stepping with previous and next, which does not remount the pane) clears the last file's text, format and draft in the same render, and a download still in flight is dropped. Before this, Edit and Save in that window wrote the previous file's text to the new path. A save that finishes after the pane moved on no longer puts its draft on the next file.
- What still decides by name: the direct-stream choice (images, audio, video, PDF, PowerPoint) is made before any bytes arrive, so a text format the `mime` library files under those (for example `.m3u`) cannot be edited.
- Saving still goes through the workspace upload RPC, the "Changed on disk" guard and `panels.fileSaved`.
- An adversarial review (a separate agent) found the security side, the plain UTF-8 round trip and the server-side protections sound; its findings on encodings, the stale pane, viewer-owned formats, NULs in text files and a size cap are the fixes above.

## Tests

`ui/src/test/file-tab-edit-any-text.test.tsx`: .ts, .mts, .css and Dockerfile edit and save; Makefile, .gitignore, .env, yarn.lock, nginx.conf, .ini, .log, gradle.properties and .scss offer Edit and show as text; an ELF binary, a .docx, a .png, a TSV `.xls` and a `.ts` holding MPEG bytes do not; a Windows-1252 .txt and a Markdown file with a NUL show but do not offer Edit; an Excel CSV with a BOM and CRLF saves with both; a pane stepping to a file still downloading offers no Edit and shows nothing of the last file; plus helper cases (byte-for-byte round trip for UTF-8, UTF-8 with BOM, UTF-16 LE and BE, CRLF; UTF-16 versus UTF-32; a NUL inside and past the first chunk; the size cap). Against the original code 21 of the 32 fail; the .ts, .css, .env, .conf, .ini, .log and .scss cases pass there, which is the evidence those were already editable.

## Current retrieval

- [file viewers and editors](../../../concepts/projects/file-viewers.md)
