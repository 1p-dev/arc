---
created: 2026-10-19
updated: 2026-10-19
---

# Notice surface: one component for every notice, warning, error and status

Every notice, warning, error and status message in the chat and around the site is drawn by one rule set, the "notice surface" block in `ui/src/index.css`, reached through `ui/src/components/ui/notice.tsx` (`Notice`, `NoticeTitle`, `NoticeText`, `NoticeEnd`, `noticeClassName`). It is the cards' quiet row (the demo's `.row`): the surface tier's shadow (`--shadow-surface`) and no ring, a 12 px radius, 12 by 14 px of padding, 13 px type, white on the page in light and `--card` in dark. Ruling 65 in an internal plan; built 2026-10-09 (lane ui-notices). Dated evidence: [the 2026-10-09 record](../../events/2026/10/2026-10-09-ui-notices-shared-surface.md).

A tone (`info`, `success`, `warning`, `danger`, or none for neutral) colours an optional accent bar (an inset 3 px shadow, so it follows the corners) and the icon, never a fill. Variants: `compact` (a one-line status that sizes to its words), `floating` (toasts, the floating tier) and `thread` (the cards' 12 px above and below in the chat).

## Rules to keep

- A new notice uses `Notice`. Never a box with `border`, a tinted `bg-*` and a tone's text colour: the tone goes on the bar and the icon, the words stay in the text colour.
- `.notice` is a grid. An svg as the FIRST child (or `.notice-icon`) takes the icon column, sized 16 px and coloured `--notice-icon` by a selector that out-ranks utilities, so icon size and colour classes on it do nothing. Every other child stacks in the words' column; `NoticeEnd` sits at the right of the first line. A bare text node as a child is an anonymous grid item, so wrap words in `NoticeText`. A widget that keeps its own layout (a clickable Link row, a collapsible, a toast) takes `noticeClassName({ tone }, false)`, the surface alone.
- `NoticeText` after a `NoticeTitle` is muted by the stylesheet (`.notice-title ~ .notice-text`).
- Only the first line of a notice shares its row with `NoticeEnd`; later lines span `2 / -1`. An `auto` end column otherwise keeps its width on every row and squeezes the lines under a dismiss or a timestamp into a narrow strip at 390 px.
- A clickable notice rises on hover with `hover:[--notice-shadow:var(--shadow-raised)]`, which keeps the accent bar; `hover:shadow-[...]` would replace the bar's inset shadow.
- shadcn's `Alert` is a `Notice` with `role="alert"`; `variant="destructive"` is the danger tone with its bar; a site can pass `tone` and `accent`.
- The tone shades are app tokens, `--tone-{info,success,warning,danger}-fg` (the 700 shade in light, the 400 in dark) beside the `--tone-*` hues, the same values the cards state under `.ui-card` (`--uc-*-fg` in `ui-cards/styles/tokens.css`). Danger's hue is red-500 in both themes because `--destructive` turns a deep red in dark.

## Sonner toasts

Sonner styles its own toasts with `[data-sonner-toast][data-styled=true]` (specificity 0,2,0). The notice rule carries `.toaster [data-sonner-toast].notice-surface` (0,3,0) in its selector list so the surface wins without restating it in utilities. That selector must carry only what has to win: the tone defaults (`--notice-tone`, `--notice-icon`, `--notice-shadow`) sit in a separate low-weight rule, or it out-ranks the tone classes (the error toast's icon stayed grey), and it sets no `position`, or it out-ranks Sonner's absolutely positioned stack (the toasts spread down the page). Both are pinned in `ui/src/test/notice-surface.test.tsx`.

## Checking it

- `ui/dev-cards/gallery-notices.html` (180 cases: the chat's widgets by their real components, the site's by their real component where one mounts from plain props, otherwise a copy of the page's markup labelled with its file and line) and `gallery-notices.shoot.mjs`.
- A live check against a dev host runs the UI from a local build with a copy of the paired browser profile; find chats that hold the interesting notices by scanning `session_index.list` and a bounded `chat.history` for `__openclaw.system ?? openclawSystem` types and `__openclaw.truncated` with `reason: "oversized"`.
- Run the UI suites from `ui/` (`cd ui && npx vitest run ...`). From the repository root, `npx --prefix ui vitest run --root ui` makes ten files fail that pass from `ui/` (23 tests: admin-api-keys-create, admin-communications-labels, admin-image-models, admin-legacy-routes, admin-mcp-page, admin-phone-lines-page, app-crash-boundary, compaction-indicator-single-source, local-source-rows, remote-author-presentation), because they read source files by paths relative to the working directory.

## Related

- [[ui-density-and-page-conventions]], [[windows-cleartype-opaque-paint]] (nothing translucent under text), [[chat-synthetic-message-cards]].
