> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The site's notices on one shared surface (lane ui-notices, ruling 65)

Date: 2026-10-09. Lane file: an internal plan (the inventory and the status). Branch `lane/ui-notices`, commits `a3e2a8771` to `6cbb40416`.

Every notice, warning, error and status message in the chat and around the site is drawn by one rule set, the "notice surface" block in `ui/src/index.css`, reached through `ui/src/components/ui/notice.tsx` (`Notice`, `NoticeTitle`, `NoticeText`, `NoticeEnd`, `noticeClassName`). It is the cards' quiet row from the demo (`.row`): the surface tier's shadow (`--shadow-surface`) and no ring, a 12 px radius, 12 by 14 px of padding, 13 px type; white on the page in light, `--card` in dark. A tone (`info`, `success`, `warning`, `danger`, or none for neutral) colours an optional accent bar (an inset 3 px shadow, so it follows the corners) and the icon, never a fill. Variants: `compact` (a one-line status that sizes to its words), `floating` (toasts, the floating tier) and `thread` (the cards' 12 px above and below in the chat).

Rules a future change should keep:

- A new notice uses `Notice`; never a box with `border`, a tinted `bg-*` and a tone's text colour. The tone goes on the bar and the icon; the words stay in the text colour.
- `.notice` is a grid: an svg as the FIRST child (or `.notice-icon`) takes the icon column, sized 16 px and coloured `--notice-icon` by a selector that out-ranks utilities, so icon size and colour classes on it do nothing; every other child stacks in the words' column; `NoticeEnd` sits at the right of the first line. A bare text node as a child is an anonymous grid item: wrap words in `NoticeText`. A widget that keeps its own layout (a clickable Link row, a collapsible, a toast) takes `noticeClassName({ tone }, false)`, the surface alone.
- `NoticeText` after a `NoticeTitle` is muted by the stylesheet (`.notice-title ~ .notice-text`), the demo's row line.
- The tone shades are app tokens, `--tone-{info,success,warning,danger}-fg` (the 700 shade in light, the 400 in dark) beside `--tone-*` hues; they are the same values the cards state under `.ui-card` (`--uc-*-fg` in `ui-cards/styles/tokens.css`). Danger's hue is red-500 in both themes because `--destructive` turns a deep red in dark.
- Sonner styles its own toasts with `[data-sonner-toast][data-styled=true]` (0,2,0). The notice rule carries `.toaster [data-sonner-toast].notice-surface` (0,3,0) in its selector list so the surface wins without restating it in utilities. That selector must carry only what has to win: the tone defaults (`--notice-tone`, `--notice-icon`, `--notice-shadow`) sit in a separate low-weight rule, or it out-ranks the tone classes (the error toast's icon stayed grey), and it sets no `position`, or it out-ranks Sonner's absolutely positioned stack (the toasts spread down the page). Both are pinned in `src/test/notice-surface.test.tsx`.
- Only the first line of a notice shares its row with `NoticeEnd`; later lines span `2 / -1`. An `auto` end column otherwise keeps its width on every row and squeezes the lines under a dismiss or a timestamp into a narrow strip at 390 px.
- A clickable notice rises on hover with `hover:[--notice-shadow:var(--shadow-raised)]`, which keeps the accent bar; `hover:shadow-[...]` would replace the bar's inset shadow.
- shadcn's `Alert` is a `Notice` with `role="alert"`; `variant="destructive"` is the danger tone with its bar; a site can pass `tone` and `accent`.

Gallery and shots: `ui/dev-cards/gallery-notices.html` (180 cases: the chat's widgets by their real components, the site's by their real component where one mounts from plain props, otherwise a copy of the page's markup labelled with its file and line), `gallery-notices.shoot.mjs`; before and after in `.local/cards-shots/ui-notices/`. Live on dev-host: `.local/cards-shots/ui-notices/tools/live-notices.mjs` (a copy of the paired profile, `--dist` serves a local build for `https://<dev-host>`); the speak-back rows are in the live-test chat `agent:main:aa:<tenant>`, a large-message notice in `agent:dev-fake-128k:aa:<tenant>`; `tools/find-live.mjs` finds such chats by scanning `session_index.list` (`projectId`) and a bounded `chat.history` for `__openclaw.system ?? openclawSystem` types and `__openclaw.truncated` with `reason: "oversized"`.

Running the UI suites with `npx --prefix ui vitest run --root ui` from the repository root makes ten files fail that pass from `ui/` (admin-api-keys-create, admin-communications-labels, admin-image-models, admin-legacy-routes, admin-mcp-page, admin-phone-lines-page, app-crash-boundary, compaction-indicator-single-source, local-source-rows, remote-author-presentation; 23 tests): they read source files by paths relative to the working directory (`readFileSync("src/App.tsx")`). Run vitest from `ui/` (`cd ui && npx vitest run ...`), or those read as failures that are not.

## Current retrieval

- [notice surface](../../../concepts/projects/ui-notice-surface.md)
