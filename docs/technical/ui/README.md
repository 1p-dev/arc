# Web UI architecture

This page explains how [Chat](https://docs.1p.dev/parts/chat/), and every other page beside it, is built.

The web app lives in `ui/`. It is a single-page React application that talks to the runtime over one WebSocket, with no server of its own in between. Anything these pages configure can also be asked of the assistant, which drives the same runtime methods; the page is where the result is checked.

## Stack and build

| Concern | Choice |
|---|---|
| Framework | React 18 with TypeScript |
| Build | Vite 5 with the SWC React plugin |
| Styling | Tailwind CSS 3 over HSL custom properties in `ui/src/index.css` |
| Components | shadcn/ui over Radix primitives, in `ui/src/components/ui/` |
| Routing | React Router 6 |
| Server state | TanStack Query 5, and the runtime client below |
| Chat thread | `@assistant-ui/react` |
| Tests | Vitest with Testing Library, Playwright for end to end |

`npm run build` in `ui/` type checks, lints, then builds, emitting pre-compressed `.gz` and `.br` files beside every asset.

Two things serve the result. The runtime serves the built control UI itself (`runtime/src/gateway/control-ui.ts`), falling back to `index.html` for unknown paths and setting the security headers described below. The container image `Dockerfile.ui` builds the same source and serves it from nginx with the gzip and brotli static modules.

Both cache the same way (`runtime/src/gateway/control-ui-static.ts` on the runtime's side). Content-hashed files under `assets/` are cached for a year as immutable. Everything else, `index.html` and `sw.js` included, is sent `no-cache` with an ETag and Last-Modified, so an unchanged file costs a 304. Where the client accepts it, the runtime sends the build's `.br` or `.gz` sibling with `Vary: Accept-Encoding`, and falls back to the file as is. `index.html` always goes out uncompressed, because its CSP hashes are computed from its own bytes. Before old tracker #845 the runtime sent every file `no-cache` with no validator and no compression, so each load downloaded about 4 MB.

## The page shell

`ui/src/App.tsx` is the root: a stack of context providers, then the router. Every route page loads through `lazyWithRetry`, so each ships as its own chunk, and the Suspense boundary sits inside `Layout` around the `<Outlet>` so the sidebar and the floating chrome stay mounted while a chunk downloads. Route updates are urgent rather than transitions: `v7_startTransition` would hold the old page on screen while a chunk loads, which reads as a stuck click. The routes render only once the gateway has connected, so `App.tsx` starts the current URL's page chunks while the entry evaluates (`lib/route-preload.ts`, reading the same route table the app renders), beside the auth refresh and the WebSocket handshake rather than after them.

`Layout` is a column: the out-of-memory safe-mode band when it applies, then the shell row holding the sidebar and the page column, whose `<main>` holds the routed page. There is no top bar; the rulings are in [private-repo/1p/plans/ui-shell/decisions/2026-oct/03-sidebar.md](https://github.com/example-org/private-repo/blob/main/1p/plans/ui-shell/decisions/2026-oct/03-sidebar.md).

The sidebar (`components/sidebar/Sidebar.tsx`) is one column, 272px by default and draggable from 220 to 340px: a title row with the instance's name and the search icon, the project row (`ProjectSelector`), New chat, the nav tree, the chat list (`SidebarRecentChats`, mounted once and never remounted) and the person's card, whose account menu holds Admin. `SidebarCollapseContext` owns the width, the hidden flag (persisted per browser as `aa:sidebarHidden`) and the peek. One icon (`SidebarToggle`) stands at the top left in every state: pinned, a click hides the sidebar; hidden, `useSidebarPeek` floats it over the page after a 250ms rest on the icon and closes it 150ms after the pointer leaves the sidebar's box, deciding from pointer position on `pointermove` rather than enter and leave events, and a click pins it. While tabs are open beside a chat (`overrideHidden`) the sidebar only floats.

Three things float over the page column's top edge, on one surface (`.shell-float` in `index.css`: h-8, rounded, the opaque card tone on the raised tier): the sidebar icon at the top left, the search pill (`shell/ShellSearch.tsx`, the new-chat page only, `lg` and up) in the centre, and the status corner (`shell/ShellCorner.tsx`) at the top right. The pill and the corner hang from zero-height layers, so they never change `<main>`'s size, and the page scrolls beneath them. The corner's widgets come from a registry (`shell/corner-items.tsx`): readouts share one pill, icon widgets follow as round buttons, the bell is always last, and the chevron menu ticks widgets on and off. The chosen set is the `shell.corner` key of `ui.prefs`, instance-wide, mirrored to `localStorage` (`aa:shellCorner`) for first paint. On `/` and `/chat/*` the corner shows the full set 10px down; elsewhere, and while tabs are open, it is the bell alone, centred on the page's 43px header band at `--shell-bell-top`. It writes its width to `--shell-corner-w` on the page column, which the pill's track and the `/search` scope strip read so neither runs under it. On a phone the page column starts below a 52px floating row (`shell/usePhoneShellRow.ts`) holding the sidebar icon, which opens `MobileSidebarDrawer` (the same column), the open chat's controls and the corner.

Pages use `PageShell`, which owns its own scroll container so `position: sticky` works, takes an optional sticky sub-header and selects the body width (`default` at 1024px, `wide` or `full`). Detail pages put their back control in their own header row (`shell/PageBackButton.tsx`). Search has three inputs over one context (`HeaderSearchContext`): the new-chat pill, which opens `/search`; the Search page's own input, bound to `?q=`; and the filter input `PageHeader` draws in the header row of every list route in `shell/header-search-pages.ts`. Ctrl K focuses the pill or the Search input when one is on screen and otherwise opens `/search`. Chat fills `<main>` directly instead of using `PageShell`.

Toasts (Sonner, `components/ui/sonner.tsx`) stand in fixed places that are known at render, so a toast's first frame is where it stays and nothing is measured: on a desktop the window's own bottom-left corner, 16px in from the left and the bottom and over the sidebar when it is open; on a phone (under 768px, not the Sidekick panel) the top centre, under the safe area and the 52px floating row that holds the sidebar icon and the bell (`TOAST_PHONE_TOP`), each toast at its own width up to the screen less 16px a side, centred by `.toaster-phone` in `index.css`. The older Radix toaster (`toaster.tsx`) takes the same places. A rule worth keeping: state set from a MutationObserver, ResizeObserver or other callback outside React is committed a task late, so when it must be in the next paint it is flushed with `flushSync` there.

## The chat's controls and the Chat settings modal

The open chat's controls float at the top left of the page column on the `.shell-float` surface (`components/assistant-ui/thread/ChatHeaderControls.tsx`): Share, information, the Chat settings gear and the actions menu. Files is the first item of the actions menu and opens the chat's Files tab; a read-only chat has no actions menu, so it gets a Files row at the foot of its information panel. The bar no longer has a Files button of its own.

The Chat settings modal (`ui/src/components/chat-settings/`) is one frame with two areas and their pages. It opens from the gear (`ChatSettingsButton`, which owns the dialog), from "Chat settings..." in the actions menu (`ChatSettingsMenuItem`) and from a real link in the information panel (`ChatSettingsLink`); all three show in a read-only chat, where the pages are given `readOnly`, and all three open This chat's first page. The registry is `tabs.ts`: the areas (All chats, the operator's settings for every chat; This chat), each holding sections, each section a title over its pages, each page an id, a label, a lazy component and `appliesTo(chat)`; a section or area with no page that applies is left out, a section showing one page is one item named by the section, and an area of one section (All chats) has its pages directly under it. A page is given the session key and `readOnly` and nothing else, and it loads and saves its own data, so pages share no state and the frame is not edited to add one (`contract.ts`). The address is `?settings=<section>/<page>` on the chat's own URL, not a path segment, because the chat's path is its session key and its depth varies; `?settings=<section>` opens the section's first page, an address that names no section opens This chat's first page, and a section keeps its former ids so old links still open (`chat-settings-address.ts`). The modal is open while the parameter is present, opening pushes one history entry, a page change replaces it, and closing from the modal steps back over the pushed entry so Back never reopens it (`useChatSettingsRoute.ts`). On a desktop the frame (`ChatSettingsDialog.tsx`, `ChatSettingsNav.tsx`, `frame-layout.ts`) is a large dialog with a rail on its left (the choice of area at its top, then the area's section titles, which are headings and never pressed, over their pages as tabs, one tab list per section) and the open page's place over its pane; on a phone it is a sheet with the choice of area under its title and a row of tabs per section. Both are one tree, so a window that crosses the breakpoint keeps the open page's state, and the arrow keys move through every page of the area as one list (up and down on the rail; on a phone left and right, and up and down too), the open page being the menu's one tab stop. This chat holds Compaction (Settings, History) and Pinned items (Pinned, Add, the latter left out of a read-only chat); All chats holds Display and Messages.

All chats gathers the settings for every chat. Display: the chat's text size (`lib/chat-text-size.ts`: Small, Default or Large, on the instance's ui.prefs key `chat.textSize` with a browser mirror `aa:chatTextSize` for the first paint, put on the document root as `data-chat-text` by `ChatTextSizeSync` and read by the `[data-chat-text]` rules in `index.css`, which size the text SmartText marks as a reply's or the operator's (`textPart`, `data-chat-text-part`), the quoted lines in a reply and the chat input's text, and nothing else: cards keep their sizes; Default is stored as a choice, and a choice the instance has not taken is kept as unsent and sent on the next connect), how messages between agents show (the operator's card, also in the actions menu), helper chats inline (`SubagentInlineContext`, this browser, also in the actions menu) and the working animation (`lib/working-animation.ts`, this browser, moved from Admin > User). Messages: the voice messages' playback speed (`lib/audio-playback-rate.ts`, which tells the loaded clips) and the warning before sending something that looks like a key (`lib/api-key-exposure.ts`, read afresh on every send), both this browser. The voice options for recording and speech stay beside the chat input.

Pinned items (`pinned/`, the Pinned and Add pages) reads the chat's pins through `pins.list` and changes them through `pins.add` and `pins.remove`, as the operator, through the one implementation the agents' `pins` tool uses (`runtime/src/agents/pins/`). For it, `pins.list` also answers with the limits, why files or texts cannot reach the session, and the registered workspace folder a pinned path is relative to (`pins-operator-view.ts`). It lists the files and texts in the order the model reads them, then the skills and tools kept loaded, each with its size in KB and who added it, and the total against the limit; it adds a file, found through `workspace.files.search` with a glob on the last part typed (names only, never contents), or typed as a path, and a short text; and a read-only chat sees the list only. The words are the tab's own: the runtime's warning past 64 KB is written for an agent, so the tab words its own from the total, and the operator's size refusal comes from `pinsSizeVerdict`'s operator advice. There is no reordering, since the runtime keeps the order items were added in.

Compaction (`compaction/`) reads through `sessions.compaction.get` and saves through `sessions.patch { compaction }`, one write after another, over the stored values it shows at once. Its Settings page holds the settings; its History page holds Compact now with how a compaction is going (`CompactNowRow`), then the past compactions, which a compaction that ends reads again. The settings are three rows: When to compact (When full, 20, 50 or 80%, or Other for any whole number in the writer's range), Summary size (Tokens, with a box for the number, or 2, 5 or 10% of the window, or Other %; switching to a share from tokens starts at 5%) and Idle. Each shows its effective figure on the chat's model and the reason when a value was clamped. A setting that cannot apply is shown fixed with one note (a memory chat, a provider that compacts on its own server, Pi's own mode), and idle's reasons are of two kinds: `off` and `chat_kind` only read as off and the switch stays usable, while the cache, server, native-mode, history-limit and memory reasons show it off with the reason and cannot be turned on. The past compactions are the chat's own list (`chat.reports.list`, newest first, finished ones only, each opening the same report the chat's own result opens, with what started it). Compact now places a request with `chat.compact` and follows the chat's own `chat.compaction.start` and `chat.compaction.end` events: an end belongs to one episode, a press whose turn is running says it will compact at the next step and waits for a start for this chat, and `chat.activity` every ten seconds is only a backstop that needs two quiet readings in a row to finish anything. A refusal no retry changes is worded plainly, and a raw reason is never shown. The chat's own compaction result carries a "What started it" line from the same wording (`lib/compaction-starter.ts`). `useChatSync` resets the window only for `chat.compaction.end` with `completed: true`, since an end now comes for every episode, including a skip or an idle check that must not blank a reply being written.

## Navigation

Both sidebars are the same two-level shape, declared once in `ui/src/components/nav/nav-tree.ts`: a row is either a leaf or a group of leaves, and nothing nests deeper. The main sidebar (`MAIN_NAV`) is New chat and the groups Dashboard and Manage, where Dashboard is both a link and a section (Active, Flows, Jobs, Scheduled, Active Agents). The Admin sidebar (`ADMIN_NAV`) is Overview plus six groups, all open at once: Installation, Models, Communications, Security, Memory and Developer. Models runs Providers, Agent Models, Decision Models, Image Models, Embedding Models, Voice Models and LLM Endpoints.

A node may carry a gate: `projects`, `concreteProject`, `advanced` or `development`. `filterNavTree` drops gated-off nodes, then any group left empty. Projects is on when the runtime advertises `project.list` in its feature list; `concreteProject` is off while the project row is on All projects. Advanced and Development are per-browser cookies toggled on Admin > Runtime (`/admin/gateway`), and Development also needs the build flag `VITE_ENABLE_DEVELOPMENT`.

`activeNavRoute` picks the longest matching route, not the first prefix match, because `/admin` prefixes every Admin page. The routes are listed in [UI routes](../reference/ui-routes.md). On a phone a three-tab bottom bar (Chat, Home, Admin) carries navigation, the sidebar opens as a drawer from the top-left icon, and the drawer form of the tree drops rows marked `hideInDrawer`.

## Project scope

The sidebar's project row carries the project selector; Admin surfaces replace the sidebar, so it is absent there. `ProjectContext` resolves a concrete project, All projects, or unresolved, and an unresolved scope fetches and paints nothing. The choice persists per browser and can be seeded by a route, after which the project row remains the authority; there are no page-local project switches.

Scope reaches the runtime as an ordinary parameter, never as ambient state on the socket: a page reads `requireProjectId()` and passes `projectId` on the call it makes. Surfaces that are intrinsically installation-wide do not read the context at all.

## The runtime client

`ui/src/gateway/` holds the browser side of the protocol.

| File | What it owns |
|---|---|
| `types.ts` | Frame types, connection states, hello payload, snapshot |
| `settings.ts`, `device-identity.ts` | Saved connection settings, and the browser's signed device identity |
| `client.ts` | `GatewayClient`: socket lifecycle, handshake, request matching, event dispatch, reconnect |
| `store.ts` | The one `gatewayClient` for the app lifetime, and `GatewayProvider` |
| `hooks.ts` | `useGateway`, `useGatewayStatus`, `useServerInfo`, `useFeatures` |

Three frame types cross the socket: `req`, `res` and `event`. The handshake is a challenge, a connect, then hello-ok, whose payload carries the server info, the snapshot, the policy and the feature list the UI gates on. `request(method, params)` mints a UUID, holds a pending entry and rejects after 30 seconds, logging the socket readyState and buffered amount. Subscribers register with `on(event, handler)`. Two synthetic events cover protocol edges: a response with no matching pending request (an async run accepted with a run id that fails later) becomes `res:error`, and a skipped sequence number becomes `seq-gap`. Reconnection backs off from one second and caps at seven. [Protocol and connection](../runtime/protocol.md) covers the wire format.

Above the client, `ui/src/monitors/` holds reactive caches. `ResourceMonitor<T>` is an abstract base: a subclass supplies `fetchData`, `eventNames` and `applyEvent`, and the base fetches on connect, applies events and publishes changes.

`ConnectionManager` blocks the app during a first connection or a setup flow, because there is no usable page underneath. A later outage offers Continue reading instead: the loaded page stays readable, every navigation surface is removed, and a persistent warning with a red viewport frame keeps the state unmistakable.

## Rendering a chat message

`ui/src/lib/message-converter.ts` turns raw transcript rows into the parts the thread renders, and this is where display history and the stored transcript part company: hidden markers are stripped, some rows are dropped, and some collapse into the group above.

The UI also renders a set of text contracts the runtime emits as purpose-built cards. `UserMessage.tsx` checks for them before any text rendering and dispatches to a component in `ui/src/components/chat/`.

| Contract | Rendered as |
|---|---|
| `[[oc:worker-task-init]]`, `[[oc:silent-exit-reminder]]`, `[[oc:worker-cancelled]]` | collapsed worker cards |
| `[[oc:tools-loaded]]`, and a successful `tools_load` result | the collapsed Load Tools card |
| `[[oc:task-event]]`, `[[oc:job-cancelled]]`, `[[oc:gateway-restart]]` | task outcome, job cancelled and restart cards |
| `[[e:job-needs-input]]`, `[[e:inbound-flow-message]]`, `[[e:web-page-reply]]` | attention, inbound message and hosted page cards |
| `[[oc:voice-warmup]]`, `[[oc:hidden-kickoff]]` | hidden |

A producer string that changes without its parser changing degrades silently to raw transcript text, so a runtime bump means re-checking the marker strings against the parsers.

A running reply's steps are one line in the reply's fixed-height footer slot, not boxes in the body. `ui/src/lib/progress-entries.ts` turns a message's content parts into `ProgressEntry[]`, and the live overlay and the durable transcript both go through that one derivation, so the log after completion is exactly what the line showed. `ProgressLine` is the live line and `ProgressLog` the panel, "What's happening" while the reply runs and "What happened" once it settles, opened from the line or from the footer's steps chevron. Labels come from one owner, `ui/src/lib/tool-names.ts`: a verb per tool, the filename rather than the path, `humaniseName` for skill and toolset ids, and a `toolHintKind` that types the thing a step names so `progress-hints.ts` can colour it, one palette for the theme-aware line and one for the log. Holds scale with the label's length and halve under a backlog, never below a 300 ms floor; with three or more steps waiting the line drops all but the last two, which the log still keeps. A line the model begins with `[*]` is a progress note, taught only by the webchat skill so no other channel sees the marker. A `skills_load` of three skills is three steps; a `tools_load` names each toolset from its arguments and each tool it attached, which needs the gateway's `toolsLoaded` projection on the live tool frame. The old `ActivityGroup` boxes and the footer equaliser are gone. The plan of record is `private-repo/1p/plans/chat-surface/sections/05-progress-line.md`.

Dividers mark boundaries rather than messages: `CompactionDivider`, which expands to a lazily fetched summary, and `ModelSwitchDivider`. Tool calls and results render through `activity.tsx`, which gives a known result shape its own widget, falling back to a raw diagnostic view. Typed system entries are model-facing by default: one appears only when its type has an explicit component. Markdown runs through `react-markdown`; raw HTML is a trust boundary, so `rehype-raw` runs only on trusted sources, always behind `rehype-sanitize`.

Some rows are drawn by who wrote them or by an operator setting rather than by their text. A row whose provenance names a local source that is not a person, an app on the `/v1` endpoints or a flow, is drawn by `UserMessage.tsx` under that source's name (`ui/src/lib/localSources.ts`), never in the operator's bubble. A Fast voice call's voice-model lines keep their `remoteLiveVoice` record through `message-converter.ts` and are drawn under the provider's name and logo. Messages between agents follow the operator's team-message setting: `ui/src/lib/team-chat-display.ts` works out the runs of consecutive team rows, and `ui/src/components/chat/TeamChatRuns.tsx` draws each run in full, as one folded line or as a marker, with the vocabulary pinned to the runtime's by `platform-tests/unit/team-chat-display-parity.test.ts`.

Approvals are typed system entries with components of their own: `ui/src/components/chat/ExecApprovalCard.tsx` for a command and `ui/src/components/permissions/PermissionRequestCard.tsx` for a permission request. The card's question is a copy of the runtime's (`ui/src/lib/execApprovalQuestion.ts`, pinned by `runtime/src/infra/exec-approval-question.ui-parity.test.ts`), and the bell (`ui/src/components/OperatorInbox.tsx`) takes an unanswered approval up only after `APPROVAL_QUIET_MS` in `ui/src/gateway/execApprovals.ts`, two minutes. The agent's Permissions sub-tab is `ui/src/components/permissions/AgentPermissionsTab.tsx`, reading and writing through `ui/src/gateway/execPermissions.ts`; what the card and the tab decide is on [Tools and tool policy](../runtime/tools.md#permission-modes-and-command-approvals).

## The Help panel

The Help panel, site assist in the source, is a chat about the page in front of you (`ui/src/site-assist/`). A surface publishes a definition through `defineAssist`: an id, a title, a coverage level (`full`, `partial`, `info` or `generic`), a summary the agent always receives, the `ui-*` skills to load, a presentation hint and optional opening prompts. Definitions are declared inline in the component that owns the surface and registered while it is mounted, so a tab or a modal owns one as easily as a page. A generic fallback sits at the bottom of the stack, so the button works everywhere.

Page context travels inside the message. Each one sent from the panel carries a trailing `<!-- site-context: {...} -->` comment holding the path, the surface id, the title and the coverage level, plus the summary on first entering a surface. It is in the message rather than a side channel because it then lands in the transcript, where delivery is inspectable, and because appending it leaves the cached prompt prefix stable. The converter strips it from display.

The panel chunk is lazy and preloaded at idle. A phone has no room for a second column, so a two-tab strip swaps between the page and its chat.

## The preview pane

`ui/src/components/chat-artifacts/` renders the preview pane as a resizable right panel beside the chat; on a phone it becomes a Preview tab, and the top and bottom bars animate away to give it the viewport. `Layout` sits above the page providers, so the mobile preview flag is a module-level store read with `useSyncExternalStore` rather than context. The resize handle is disabled through its own API when closed, because a zero-width panel still caught edge drags through its enlarged hit area.

## Performance rules

- Idle surfaces must be render-idle. Anything animating for more than a moment animates `transform` and `opacity` only: paint properties and animated custom properties tick style, paint and commit on the main thread every frame, and commit cost scales with DOM size. Chrome cannot composite a transform animation on an SVG element, so animate a wrapper.
- `requestAnimationFrame` loops stop themselves and restart from the prop that activates them. Heavy pages are lazy by default, and optional global surfaces load their chat runtime only when opened.
- The notes' rich editor (`MarkdownEditor`, Plate on Slate) loads only when a note is open: every notes surface takes it from `components/notes/editor-chunks.ts`, and `FileViewer` and the file tab's editor (`FileTabEditor`, which loads `FileTabRichEditor`) load it only to edit a markdown file, so neither the entry nor the chat pages fetch it. `src/test/eager-graph.test.ts` fails when a static import pulls it back into the entry or the home page; `node scripts/eager-graph.mjs --route <module>` prints what any lazy module's first load fetches.
- Never use estimated-height `content-visibility` on the chat transcript: revealing an unmeasured row swaps the estimate for its real height and moves the reader's text, because the thread owns its own scroll anchoring. The fixed-size form is still used on long uniform lists.
- A deliberately scrolled-up reader is never moved. One follow controller owns `scrollTop`, and insertions above it are compensated against a captured element anchor, not total scroll height, because an appended message produces the same growth signal.
- Ask the runtime for a bounded answer: a count method rather than a list to reduce in the browser, and a projection computed at the producer rather than a rule restated in the UI.

## Content security policy

The runtime sets the policy for the pages it serves, in `runtime/src/gateway/control-ui-csp.ts`, beside `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

- `default-src 'self'`, with `base-uri`, `object-src` and `frame-ancestors` at `'none'`.
- `script-src 'self' blob:`, plus a SHA-256 hash for each inline script actually present in the served `index.html`. There is no `'unsafe-inline'`: the document always takes the hashed branch, where a level 3 policy ignores it anyway. `blob:` covers the audio worklet the voice client loads.
- `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com` and `font-src 'self' https://fonts.gstatic.com`.
- `img-src 'self' data: https: blob:`, `media-src 'self' blob:` for the file viewer, and `connect-src 'self' ws: wss: blob:`.

Client code therefore cannot introduce an inline script: the boot splash is revealed by CSS in `ui/index.html` and removed by bundle code on mount, and per-installation assets (manifest, icons, favicon) are served same-origin from `/__branding__/*` rather than as data URLs.

## Related

- [Architecture overview](../architecture/README.md)
- [Protocol and connection](../runtime/protocol.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Projects](../subsystems/projects.md)
- [Site Assist](../subsystems/site-assist.md)
- [UI routes](../reference/ui-routes.md)
- Customer pages: [Chat](https://docs.1p.dev/parts/chat/), [The preview pane](https://docs.1p.dev/parts/preview-pane/), [Help](https://docs.1p.dev/parts/help/)
