---
created: 2026-02-26
updated: 2026-10-19
---

# File Viewers and Editors

## WorkspaceFileModal (Fullscreen File Viewer/Editor)

**Retired 2026-10-13:** `WorkspaceFileModal` and `WorkspaceRichMarkdownEditor` were deleted. Files now open as tabs beside the page (`PageWithTabs`, `usePageTabs()`) or beside the chat, and text files are edited in their tab (`FileTabEditor`); an explorer outside a `PageWithTabs` sends the file to `/workspaces/<id>?file=` (an internal note). The notes below describe the modal for the code and history that still mention it.

- Single fullscreen portal (`createPortal` to `document.body`, `fixed inset-0 z-[200]`)
- Two modes: `"view"` (read-only) and `"edit"`
- View mode: centred filename header, Download/Edit/Close buttons
- Edit mode (markdown): Plate.js (`MarkdownEditorRoot`/`EditorToolbar`/`MarkdownEditorContent`)
- Edit mode (other text): `AutoGrowTextarea` in centred card
- Edit button only for text-mime files in named workspaces

## FullscreenMdEditor (Shared Component)

`ui/src/components/FullscreenMdEditor.tsx` -- reusable fullscreen Plate.js markdown editor portal. Used by `AgentDetail.tsx` (standalone portal for agent info files).

## AudioPlayer (WaveSurfer)
- `waveColor: "#60a5fa"`, `height: 288`, `barWidth: 4`
- VU meter background: Web Audio `AnalyserNode`, 64 bars mirrored, big-pixel lattice
- Visualiser toggle persisted to localStorage `oc:visualiser`

## VideoPlayer (Plyr)
- YouTube-style play/pause flash overlay: DOM refs, `classList.add` trick
- Spacebar toggles via document-level keydown listener

## Document Viewers
- PdfViewer: fetch-to-blob then `<iframe src={blobUrl}>`
- XlsxViewer: SheetJS `sheet_to_html()` with `dangerouslySetInnerHTML`; multi-sheet tabs
- DocxViewer: `mammoth` `convertToHtml` with `dangerouslySetInnerHTML` in `.prose` wrapper
- DownloadCard (`viewers/DownloadCard.tsx`): any file no viewer takes (archives, installers, disk images, other binaries) gets a centred surface card with its kind icon (`WORKSPACE_LINK_ICONS`), name, kind and size (`fileKindLabel`, `base64ByteLength`) and one Download button, in place of the old "Binary file -- download to view." line (operator, 2026-11-03). It saves the bytes it holds, or the direct URL (fetched with the bearer token when one is given), and learns a linked file's size from a one-byte range request (`Content-Range`). The preview pane never pulls an archive's bytes through the RPC: a name `workspaceLinkKind` calls an archive gets a signed `download=1` link instead (`downloadOnly` in `FilePreviewPane.tsx`), while other unknown names are still read by their bytes, since they may be text. Tests: `ui/src/test/file-viewer-download-card.test.tsx`, `ui/src/test/file-preview-pane.test.tsx`.

## Markdown Preview Frontmatter

`FileViewer.tsx` keeps one Markdown renderer, but the preview branch separates
YAML frontmatter from body content before rendering. Frontmatter is shown in a
collapsible monospace `FrontmatterBlock`; the Markdown editor still opens the
raw file unchanged. The splitter handles UTF-8 BOM, CRLF, missing closing
fences, and ordinary Markdown documents without frontmatter.

## MIME Types
- Two runtime tables, and a viewer format must be in both. `MIME_BY_EXT` in `runtime/src/workspaces/files.ts` types what the workspace file API returns (`extensionMime`, used by `readWorkspaceFileForDownload`, `readWorkspaceFileBounded` and `resolveWorkspaceFileForTransfer`, the calls the viewers fetch bytes through). `WORKSPACE_MIME` in `runtime/src/gateway/player-one-http/handler.ts` types what the signed-URL `handleWorkspaceFile` route streams (`workspaceFileMime`, anything unlisted is `application/octet-stream`). The old `plugin/src/http-handler.ts` is gone with the `plugin/` directory.
- The tables are not identical on purpose. The route's table adds what an HTML preview loads from its folder (`.css`, `.js`, `.mjs`, fonts) and `.ppt`, and leaves out `.html`: an HTML file opened by its link is a download, so a page never runs on the instance's origin (a preview draws it in a sandboxed frame from its text). `workspaceFileMime` appends `; charset=utf-8` to `text/*` and `application/json` so a signed link opened in a browser does not show mojibake (`workspace-file-mime.test.ts` pins both).
- `.webm` is video/webm (not audio); `.weba` is audio/webm

## BOM-aware text decoding

`decodeText` in `WorkspaceFileModal` inspects the first bytes to choose the correct decoder:
- `FF FE` → `TextDecoder("utf-16le")` -- Google Ads Editor, Excel CSV exports
- `FE FF` → `TextDecoder("utf-16be")`
- `EF BB BF` → `TextDecoder("utf-8")` with BOM stripped via `bytes.slice(3)` (not `.subarray` -- fails TypeScript `BufferSource` constraint on `TextDecoder.decode()`)
- Fallback → UTF-8

Windows-1252 / Latin-1 have no BOM; accepted limitation. The file tab uses the shared byte-based rule below rather than this modal-local decoder.

## The file tab edits any text file, judged by its bytes

The preview panel's file tab (`ui/src/components/right-panel/FilePreviewPane.tsx`, mounted only by `ui/src/components/panels/PanelHost.tsx`, as a file tab and inside a Files tab) edits any text-based file (operator rule, 2026-10-16). It used to offer Edit only when the file's MIME passed a text allowlist fed by the runtime's extension table (`MIME_BY_EXT` in `runtime/src/workspaces/files.ts`) and the pane's own override table plus the `mime` library. Every extension outside both (Dockerfile, Makefile, `.gitignore`, lock files, `.properties`, `.gradle`, `.tf`, `.proto`) arrived as base64 and showed "Binary file", and `.mts` and `.ts` map to `video/mp2t` in the `mime` library, so the tab streamed `.mts` to the video player.

`ui/src/lib/file-mime.ts` owns the rule. `decodeDownloadedFile(contentBase64, mimeType)` reads the bytes and returns the content, the MIME to show it by and, when the text may be edited, its `TextFileFormat`.

- Text is no NUL in the first 8000 bytes and valid UTF-8, or UTF-16 with its byte-order mark. Such a file is editable whatever the server called it, and shown as `text/plain` when its MIME was not a text one.
- A format with a viewer of its own (images, audio, video, PDF, Word, Excel, PowerPoint) keeps that viewer even when its bytes are text: an `.xls` that is really an HTML table or TSV still goes to the spreadsheet viewer, and an empty `.docx` is not editable.
- A file under a text MIME whose bytes are not clean text (an old 8-bit encoding, a stray NUL, a `.ts` that is really MPEG video) is shown as text with U+FFFD for what UTF-8 cannot read, but is not editable, because a save would rewrite those bytes.
- Text over `MAX_EDITABLE_TEXT_BYTES` (4 MiB) is read-only, since the editors redraw the whole text per keystroke.
- A save writes the file back in its own format: `encodeTextFile(text, format)` keeps the encoding (UTF-8, UTF-16 LE or BE), the byte-order mark and CRLF line ends (a text box returns LF only). An unchanged save is byte for byte; a file with mixed line ends is saved with LF.
- Moving to another file in the same pane (a Files tab stepping previous and next does not remount it) clears the last file's text, format and draft in the same render and drops a download still in flight. Before, Edit and Save in that window wrote the previous file's text to the new path.
- The direct-stream choice (images, audio, video, PDF, PowerPoint) is still made by name before any bytes arrive, so a text format the `mime` library files under those (for example `.m3u`) cannot be edited.
- Saving still goes through the workspace upload RPC, the "Changed on disk" guard and `panels.fileSaved`. The Sidekick viewer window (`ui/src/pages/SidekickView.tsx`) has no editing at all.

The pane's duplicated `CODE_EXT_OVERRIDES`, `inferMimeType`, `isTextMime` and decoders are gone; `FileViewer`'s `isTextLikeMime` and the Sidekick hook's `decodeText` use the shared helpers, `encodeTextToBase64` in `lib/file-edit.ts` is gone, and `jsonc` and `json5` map to `application/json` in the shared table. Tests: `ui/src/test/file-tab-edit-any-text.test.tsx` (byte-for-byte round trips for UTF-8, UTF-8 with BOM, UTF-16 and CRLF, a NUL inside and past the first chunk, the size cap, the stale-pane case). Dated record: [the file tab edits any text file (2026-10-16)](../../events/2026/10/2026-10-16-file-tab-edits-any-text-file.md).

## Direct-URL streaming for media files

`canDirectPreview` skips the base64 download round-trip for audio, video, image, PDF, and PowerPoint files (`canPreviewFromDirectUrl`) when a named workspace ID is available. A signed URL is derived and passed directly to the viewer. PowerPoint streams as a LibreOffice-converted PDF (see an internal note): the signed URL carries `preview=pdf` and `viewerMimeType` maps the deck to `application/pdf`, so it renders through the wide-doc (PDF) branch.

- `inferMimeType` uses the `mime` package to guess content-type from filename before the API response arrives
- `downloadDirectUrl` derives a download-flavoured signed URL for streaming files
- `viewerLoading` covers both legacy loading state and async signed-URL fetch
- FileViewer: images prefer `directUrl` over data URI reconstruction; spinner while URL not ready
- PdfViewer: signed URL used directly as `<iframe src>` (no extra fetch/blob round-trip)
- `fetchBinaryBlob` signature simplified (removed unused `content`/`mime` params)

## Signed URLs (HMAC-SHA256)
- The signed message is `signedFileLinkMessage` (`runtime/src/workspaces/signed-file-link.ts`; the browser's copy `ui/src/lib/signed-file-link.ts`, pinned by `signed-file-link.ui-parity.test.ts`): `<expires>:<workspaceId>:<path>`, and for a link with a `preview` parameter `preview=<percent-encoded value>:` ahead of it (2026-10-20), so the PowerPoint preview is served only to a link minted for it and such a link is refused the deck itself. `expires` is the 7-day window's start plus two windows; the route allows at most two windows and five minutes ahead.
- Keys: the paired device's operator token (the URL carries `deviceId`), or the runtime token for server-side callers. The legacy `?token=` form (`${window}:${workspaceId}:${path}`, window `floor(unix_seconds / 300)`) is still accepted, never with `preview`.
- Client: `crypto.subtle` HMAC-SHA256 in `gateway.signedUrl()`
- Video/audio/image and PDF/PowerPoint load the signed URL directly as the element `src` (media element / iframe), with no Bearer fetch -- the `viewerLoading` gate holds the PDF/PowerPoint render until `signedDirectUrl` resolves, so `PdfViewer` always receives the token-less signed URL. Only XLSX/DOCX pull the bytes into JS (SheetJS/mammoth need an `ArrayBuffer`), so they alone use the `directUrl` + `directUrlToken` Bearer-header fetch, and only while signing is still pending: `directUrlToken={signedDirectUrl ? undefined : gateway.token}` drops the token to the plain signed URL once it resolves.

## Preview HTTP response contract (2026-07-18)

Two fixes landed on `/__jobs__/workspace-file` on the same day. Both are about
what the response headers promise, not about how any viewer renders. Full
verbatim detail: an internal note.

### Content-Disposition is now unconditional

Operator symptom: our own download button produced the right filename, but the
PDF viewer's built-in download and right-click "save as" saved files as
`workspace-file` (and `media-file` on the media route). Those browser-native
saves hit the same signed URL without `download=1&filename=...`, so they got no
filename header and fell back to the URL's last path segment.

- `handleWorkspaceFile` (then in `plugin/src/http-handler.ts`, now `runtime/src/gateway/player-one-http/handler.ts`) now puts
  `Content-Disposition` on `commonHeaders` unconditionally: `inline` for normal
  preview loads, `attachment` when `download=1`. Rendering is unchanged. Because
  it rides on `commonHeaders`, the 304 and 206 (Range) responses carry it too,
  which is harmless.
- `buildContentDisposition(fileName, kind)` emits both `filename="..."` (quotes,
  backslashes and CR/LF replaced with `_`) and `filename*=UTF-8''<encoded>`.
- PowerPoint: `preview=pdf` serves a LibreOffice-converted PDF, so the inline
  name becomes `<deck>.pdf` (extension swapped). Both download paths --
  `FilePreviewPane.handleDownload` and `WorkspaceFileModal.downloadDirectUrl`,
  consumed by its `download` callback -- delete `preview` and set
  `download=1&filename=<name>`, so a download still returns the original
  editable deck under its own name, and the anchor's `link.download` agrees with
  the server's attachment name.
- `handleMediaFile` (`~/.openclaw/media`: generated images, TTS output) sends
  `inline` with `basename(abs)` for the same reason. Its cache policy stays
  `private, max-age=86400, immutable`; the no-cache change below is workspace
  files only, because media outputs are written once.
- Blob-backed viewers can never be covered: `blob:` URLs carry no filename.
  `FileViewer.tsx` `PdfViewer` sets the iframe `src` to the URL directly only
  when `directUrl` is present and `directUrlToken` is not; with a token it
  fetches to a blob. `WorkspaceFileModal` passes
  `directUrlToken={signedDirectUrl ? undefined : gateway.token}`, so the only
  remaining unnamed-save window is the brief pre-signing moment in the modal.
- No test covers these headers (`tests/smoke/workspace-files.test.ts` exercises
  the RPC surface, not HTTP headers). Needs a plugin rebuild/deploy to show on a
  live instance.

### Mutable files must revalidate (supersedes the immutable policy)

Symptom: a workspace PDF replaced in place by an agent shell command could stay
stale in the preview, while renaming the same bytes and opening the new path
showed the correct document immediately. High-confusion failure -- the operator
can mistake a superseded document for the current file.

- Already correct, and not the cause: the workspace watcher observes raw
  filesystem writes rather than only workspace tool calls, and
  `workspace.files.updated` carries the exact workspace-relative path (a live
  bare-metal probe confirmed a `cp` overwrite produced the event and changed the
  ETag). `RightPanelContext.applyPreview` also bumps `previewRefreshNonce` on
  every open intent, including a repeat of the same workspace ID and path, which
  `FilePreviewPane` converts into a new `__aa_preview_rev` revision URL. The
  original report came from a release predating path-aware watcher events and
  the internal-capture noise filter.
- The real defect was the HTTP cache contract. `/__jobs__/workspace-file` served
  mutable files as `Cache-Control: private, max-age=604800, immutable`. Revision
  query parameters normally hid it, but a missed event, page reload, restored
  preview or reused revision URL could make the browser reuse week-old bytes
  without ever consulting the route's ETag. Renaming worked only because it
  guaranteed a new URL.
- Fix (current): `runtime/src/workspaces/file-cache.ts` owns the mutable-resource
  contract, exporting `WORKSPACE_FILE_CACHE_CONTROL = "private, no-cache"` and
  `buildWorkspaceFileEtag(fileSize, modifiedMs)` (hex size, hyphen, hex
  truncated mtime, quoted). Extracted from the large HTTP handler so it is
  explicit and unit-testable. `no-cache` still permits a private copy; it just
  forbids reuse without revalidation. The size-and-mtime ETag plus
  `Last-Modified` keep unchanged files cheap (304), while an in-place overwrite
  returns 200 with new bytes. Signed URL lifetime is unchanged.
- Scope is not PDF-specific. The shared `commonHeaders` cover every directly
  streamed workspace preview -- images, audio, video, PDFs, PowerPoint source
  files and converted PowerPoint previews -- plus the same direct transport used
  by `WorkspaceFileModal` and Markdown assets. Text, Markdown, self-contained
  HTML, code and Flowdown previews do not depend on the browser asset cache;
  they re-download through workspace RPCs when the selected path changes.
- Hosted sites are separate: the `/__files__/` handler
  (`runtime/src/agents/tools/host-site.ts`) already serves HTML, CSS, JS and other
  assets with `Cache-Control: no-cache`, and `UrlPreviewPane` remounts the
  iframe (`key={frameKey}`, gated by `shouldReloadWorkspacePreview`) when any
  identified backing workspace path changes. Arbitrary third-party URLs keep the
  remote site's own cache policy, though an explicit Player One preview refresh still
  remounts the iframe.
- Live acceptance on a commit-pinned probe: raw shell overwrite emitted the
  selected path, a stale `If-None-Match` received 200, the ETag changed, the
  bytes matched the replacement, and the response carried `private, no-cache`.
  The same run passed PowerPoint-to-PDF preview, PDF range streaming, original
  deck retrieval under the same revalidation policy, a directly streamed PNG,
  hosted-site reload paths and the internal agent-capture noise filter.
  Temporary workspaces, sessions and fixtures were removed in the harness
  `finally` block.
- Regression cover: `tests/unit/workspace-file-cache.test.ts`,
  `tests/unit/pptx-preview.test.ts`, `tests/unit/fold-change-notifier.test.ts`,
  `ui/src/test/preview-utils.test.ts`,
  `ui/src/test/file-preview-pane.test.tsx`,
  `ui/src/test/url-preview-pane.test.tsx`. Plugin production build and
  `runtime/node_modules/.bin/tsgo -p plugin/tsconfig.json` also pass.

The complementary half -- which watcher events are allowed to trigger a reload
at all (`shouldReloadFilePreview`, `shouldReloadWorkspacePreview`,
`normaliseWorkspacePreviewPath`, the capture noise filter) -- lives in
an internal note and is not repeated here.

## Inline HTML Media in Chat (2026-03-31)

`MarkdownText` component now supports inline HTML media tags via `rehype-raw` + `rehype-sanitize`.

- **Whitelist:** `<video>`, `<audio>`, `<source>`, `<iframe>` with safe attributes
- Custom component renderers enforce `controls` on video/audio, `sandbox` on iframes, consistent styling
- Only applied to main `MarkdownText`, not reasoning blocks
- Agents should prefer `workspace_write_file` + workspace:// links for persistent content; inline HTML is a fallback for when agents embed media tags directly

**Root cause for addition:** GPT 5.4 embedded `<video>` and `<iframe>` tags inline, which were stripped by react-markdown (no rehypeRaw). The tool description on `serve_file` encouraged agents to deliver content this way. See also [serve_file tool](../tools/serve-file.md) for the scope change.

## Image Zoom/Pan/Pinch (2026-04-06)

`react-zoom-pan-pinch` wraps the `<img>` in `FileViewer.tsx` with `TransformWrapper` / `TransformComponent`.

- Chosen over `react-medium-image-zoom` (redundant overlay on already-fullscreen modal) and `yet-another-react-lightbox` (heavyweight, duplicates sibling nav state)
- Features: wheel zoom, drag pan, double-click zoom in, pinch on mobile, `minScale:1` / `maxScale:8`, centred on init
- Floating toolbar bottom-right: zoom-out / reset / zoom-in (Lucide `Minus`, `RotateCcw`, `Plus`)
- `key={src}` resets zoom state when navigating between sibling files
- No conflict with existing arrow-key sibling navigation (pan uses mouse drag)

## File Preview Navigation
- `siblingFiles` + `onNavigate` props from WorkspaceExplorer
- Prev/next overlay buttons with keyboard arrow support

## Related

- [[right-panel-preview-lifecycle]] -- pane visibility, mount URL and
  live-reload concerns that sit above the viewer itself.
- an internal note -- PowerPoint conversion and the watcher-event reload
  gating shared through `preview-utils.ts`.
- [serve_file tool](../tools/serve-file.md)

## History

- 2026-06-12: Markdown preview separates YAML frontmatter into a collapsible
  monospace block while leaving raw edit mode unchanged.
- 2026-07-18: `/__jobs__/workspace-file` and `/__jobs__/media-file` always send
  `Content-Disposition`, so browser-native and PDF-viewer saves get the real
  filename instead of `workspace-file` / `media-file`.
- 2026-07-18: Workspace file responses moved from `private, max-age=604800,
  immutable` to `private, no-cache`, with the policy and ETag builder extracted
  to the file-cache module (`runtime/src/workspaces/file-cache.ts`), so an in-place overwrite can no
  longer serve stale bytes at the same path.
- 2026-07-24: Corrected the signed-URL summary. PDF and PowerPoint load the
  signed URL directly (like video/audio/image), not via a Bearer fetch; only
  XLSX/DOCX take the `directUrl` + `directUrlToken` path, and only until signing
  resolves. Added PowerPoint (`preview=pdf`) to the `canDirectPreview` list.
