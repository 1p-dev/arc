---
created: 2026-02-26
updated: 2026-04-03
---



# Artifact and Canvas UX

Chat-integrated artifact/canvas panel for the Agency Agent UI. Allows agents to produce structured outputs (documents, code, HTML previews) that render in a sliding right pane alongside the conversation.

## Design decisions

**Preserve existing chat design:** The artifact pane is additive -- the chat column does not change layout when no artifact is present.

**Pane open condition:** The artifact pane opens only when there is content to show. It does not render an empty shell.

**No top header on the pane:** The pane has no dedicated header section. Controls (close, fullscreen) float over the content area in a white circle.

**Fullscreen scope:** Fullscreen expands the entire chat-plus-artifact container, not just the pane.

**Animation:** Open/close transitions are 150ms.

**Artifact card in chat:** Each artifact is represented as an inline card in the message flow. Clicking the card opens or switches the canvas pane to that artifact.

**Artifact description:** The card shows an actual summary of the artifact content, not a duplicate of the title.

**Markdown editor:** Markdown artifacts use the existing site editor (Plate.js), not a plain textarea.

## Artifact protocol injection

### Current (2026-02-28): client-side, every message

Artifact protocol instructions are injected exclusively by the web UI. `ChatArtifactWorkspace` injects the "Web Artifacts" system prompt via `extraSystemPrompt` on **every message** (not just the first). This goes through the gateway's system prompt slot -- invisible to chat history, only fires for web UI artifact users.

The prompt explicitly tells the agent "You DO have artifact support" and references "canvas/editor/preview pane beside the chat". Agents are instructed to confirm capability when asked.

**Key advantage:** Non-web sessions (heartbeats, Telegram, CLI) never see artifact instructions.

### Previous (2026-02-26, removed 2026-02-28): server-side injection

`buildArtifactCapabilityNote()` in the `before_prompt_build` hook injected instructions into every first-turn main chat session via `prependContext`. Removed because it affected all session types indiscriminately and the text appeared as part of the user's message.

### Canvas tool denial

The `canvas` tool (for paired hardware nodes) is now denied via `plugin/src/tool-deny.ts` to prevent agents confusing it with the `:::artifact{...}:::` text protocol. See [tool deny decision](../decisions/tool-deny.md).

## Parsing

Artifacts are parsed out of assistant message content via `parseArtifacts`. The parser must handle:
- Content rendered before parsing completes (race condition): fixed by not displaying raw text until parsing is done
- HTML artifacts initially rendering as raw source instead of live preview: fixed by detecting MIME type before first render
- On reload, artifact preview missing and source visible: fixed by re-parsing on mount

**Known bug fixed:** `URI malformed` error in `parseArtifacts` caused by unencoded characters in artifact content. Fixed by wrapping decode calls in try/catch with a fallback.

**Known bug fixed:** `Cannot access 'showArtifactPane' before initialization` -- temporal dead zone caused by `const` declarations referenced in a closure before they were initialised. Fixed by hoisting or reordering declarations.

## Streaming UX (2026-02-28)

**Streaming indicator:** `ArtifactStreamingIndicator` component in `thread.tsx` -- rounded box with Loader2 spinner and "Generating artifact..." text. Shows below chat content when an artifact block is being streamed. Detection uses `sanitized.includes(":::artifact{") && sanitized.length > parsed.chatText.length` to catch incomplete blocks (since `parseArtifacts` returns empty artifacts array for incomplete blocks).

**Streaming state context:** `ArtifactStreamingContext` (React Context) replaces prop drilling through Thread's `components`. Keeps component references stable so assistant-ui does not remount message components at 60fps.

**Render deduplication:** `lastEmittedRef` cache in `useChatSync.ts` skips `setStreamingMessage` when output text and tool count are unchanged. During artifact streaming, visible chatText stays the same while hidden artifact content grows -- this eliminates redundant re-renders. Additionally, `artifactStreamingRef` guard only calls `setArtifactStreaming` when the value actually changes.

**400ms thinking hold:** Minimum hold time for `ThinkingIndicator` via `holdThinking` state and `holdTimerRef`. Prevents thinking dots from flashing for a single frame.

## Chain-of-thought rendering

Implemented via the assistant-ui chain-of-thought guide pattern. Thinking steps render collapsed by default and expand on click.

## Component structure

- `ArtifactPane` -- sliding right panel, houses the active artifact viewer/editor
- `ArtifactCard` -- inline chat card; clicking it activates the pane
- `FileViewer` -- shared viewer/editor component (also used by `WorkspaceExplorer`); type matrix:
  - text / code / markdown: editor (CodeBlock / Plate)
  - HTML: sandboxed iframe
  - images: `<img>` tag
  - JSON / CSV: table view
  - binary: download-only
- `useArtifactPane` -- state hook managing open/closed/active artifact

## History

- 2026-02-26: Initial implementation; multiple UX iterations; parsing bugs fixed; chain-of-thought added; system prompt updated
- 2026-02-26: Added `buildArtifactCapabilityNote()` to `before_prompt_build` hook; injects artifact protocol instructions on first turn of main chat; fixes agents misusing `canvas` tool instead of `:::artifact{...}:::` text protocol
- 2026-02-28: Removed server-side `buildArtifactCapabilityNote()` entirely; artifact protocol now client-side only via `ChatArtifactWorkspace.extraSystemPrompt`; canvas tool denied via `plugin/src/tool-deny.ts`
- 2026-02-28: Streaming UX -- ArtifactStreamingIndicator, ArtifactStreamingContext, emitStreamingMsg dedup cache, 400ms thinking hold; capability note switched to every-message injection with explicit "You DO have artifact support" wording
- 2026-03-09: CSP breakage fix -- Player One routing refactors (early March) started applying `script-src 'self'` CSP to SPA pages, blocking inline scripts in srcdoc artifact iframes. The initial compiled-file workaround was superseded by the source-built CSP policy. Blob URL and dedicated endpoint approaches were tried first but hit CSP `default-src 'self'` frame-src fallback and deployment constraints respectively.
- 2026-03-20: CSP patch upgraded to v2 -- also adds `blob:` to script-src for AudioWorklet modules (voice pipeline)
- 2026-04-02: FileViewer `wideMode` prop added (centred readable width for markdown/text); agency-workspaces and agency-system SKILL.md updated with live preview triggers and canvas guidance
- 2026-04-03: `preview_url` tool added -- opens any URL in an iframe preview pane (always wide mode); `UrlPreviewPane` component with dark glass controls + drag handle; `openUrlPreview()` in RightPanelContext; `url-preview` tool type in RightPanel; `ChatArtifactWorkspace` handles tool completion
