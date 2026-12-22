---
created: 2026-03-06
updated: 2026-03-06
---

# Theme / Dark Mode

## Setup

- `next-themes` `ThemeProvider` wraps the app in `App.tsx`
- Attributes: `attribute="class"`, `defaultTheme="light"`, `storageKey="aa-theme"`
- CSS variables in `index.css` have both `:root` (light) and `.dark` sections

## UI

- Settings page has an "Appearance" tab with Light / Dark / System toggle

## Colour Tuning

- Muted foreground darkened: light 46% to 36%, dark 55% to 62%
- Sidebar foreground: light 30% to 24%, dark 80% to 85%

## Chat UI Components (2026-03-06)

- **Stop button:** `SendOrCancel` component in `thread.tsx` -- reads `isRunning` from `useAuiState`, shows `ComposerPrimitive.Cancel` (filled square) or `ComposerPrimitive.Send` (arrow up). Wired via `onCancel: cancelRun` in `useExternalStoreRuntime`.
- **Overlay scrollbar:** `.scrollbar-overlay` CSS class (`overflow-y: overlay`) on thread viewport -- no gutter space reservation.
- **ResizablePanel layout shift fix:** `ChatArtifactWorkspace` sets `defaultSize` based on `rightPanelVisible` so right panel starts collapsed (0%) instead of expanding then collapsing.
- Other: `CopyablePre`, `MessageCopyButton`, `ActivityGroup` with deduped tool counts, `TOOL_DISPLAY_NAMES` map.
