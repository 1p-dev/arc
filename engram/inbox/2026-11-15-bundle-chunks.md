# The UI bundle re-chunked: what the first load carried, what moved, and the rules (2026-11-15)

Frank asked (15 November) for "an optimize (re-chunk?) on our js chunks ... so that when we load we're doing it progressively". Arc lane `bundle-chunks` measured the production build, moved what the first screen does not need out of the entry, split the entry's third-party code into long-lived vendor chunks, folded the tiny chunks, and added a prefetch of the likely next pages. Commits: the bundle report, heavy features at their use site, then vendor chunks with the minimum chunk size, the prefetch and the `ui-performance` skill (shas in the lane's report; they change if the push rebases).

## Before (measured with the report on the build-host runner: origin/main 7247046647 for the first findings, 19e47d7321 for the table below)

- One entry chunk with everything static in it: 1,837 KB raw, 554.6 KB gzip. No `manualChunks`, no `build` block in `ui/vite.config.ts`. Every route page was already lazy (`lazyWithRetry` in App.tsx's `appRoutes`, and `lib/route-preload.ts` starts the URL's page chunks while the entry evaluates, #845).
- 292 JS chunks, 158 of them under 2 KB gzip. JS total 2,920 KB gzip, CSS 79 KB gzip.
- First load, JS gzip (files): `/` and `/chat/...` (Index) 1,096.1 KB (87); `/admin` 563.7 KB (8); `/admin/models` 653.9 KB (34); `/admin/usage` 671.7 KB (12).
- What the entry carried that the first screen does not need: the chat's whole Markdown stack (react-markdown, remark-gfm, rehype-raw with parse5 and entities, micromark, mdast, unified, vfile, mime, the chat's `markdown.tsx` and `FileViewer`), about 850 KB of the 1,837 KB before minification. One chain brought all of it in: `Layout.tsx > ModelNewsModal.tsx > assistant-ui/thread/markdown.tsx`. The model news dialog opens once per catalogue revision.
- On the chat page beyond the entry: the voice client (`VoiceOrb` with `voiceBotApi`, protobuf and the Pipecat frames, about 27 KB gzip) through a static import in `Thread.tsx`, drawn only in voice mode; the Flowdown parser and canvas (`roughjs`, about 22 KB) through `PanelHost.tsx > FlowdownPane`, drawn only in a flow tab.

## What moved

- `ModelNewsModal` is now the gate (the hook and the announcement check) and `ModelNewsDialog` the lazy body with the Markdown renderer. Entry 554.6 to 414.5 KB gzip; `/admin` first load 563.7 to 423.8 KB.
- `VoiceOrb` in Thread and `FlowdownPane` in PanelHost load with `lazyWithRetry` behind `Suspense fallback={null}`.
- `ui/scripts/vendor-chunks.ts` is the build's `manualChunks`: the entry's static third-party graph goes into `vendor-react`, `vendor-ui` and `vendor`. Ordered groups; whatever a group imports joins it or an earlier one.
- `experimentalMinChunkSize: 4_000`.
- `ui/src/lib/route-prefetch.ts`: a link's page on `pointerover` or `focusin` (one delegated listener each, each path matched once), and `/` and `/admin` two seconds after the load event at idle; nothing on Save-Data or 2G for the idle part, nothing at all in a Sidekick presentation. Started from an effect in App.

## After

Before is main at 19e47d7321 with only the report added; after is the lane on top of it (01cc53fd23 before the push). Gzip level 9; a page's first load is the entry's static closure plus the page chunk's.

| | before | after |
| --- | --- | --- |
| entry chunk, JS gzip (raw) | 564.3 KB (1,864 KB) | 295.8 KB (1,007 KB), plus vendor-react 52.7, vendor-ui 44.5 and vendor 30.6 KB |
| entry first load, JS gzip | 564.3 KB, 1 file | 423.6 KB, 4 files (index.html's modulepreload links) |
| entry first load, CSS gzip | 53.3 KB | 53.3 KB |
| all JS, raw / gzip | 9,420 / 2,928 KB | 9,415 / 2,923 KB |
| JS chunks (under 2 KB gzip) | 293 (160) | 232 (81) |
| static cycles between chunks | 0 | 0 |
| `/` and `/chat/...` (Index) first load | 1,102.4 KB JS in 86 files, 61.8 KB CSS | 1,072.2 KB in 79 files, 57.1 KB CSS |
| `/admin` | 569.5 KB, 7 files | 431.7 KB, 8 files |
| `/admin/models` | 661.7 KB, 33 files | 526.6 KB, 28 files |
| `/admin/usage` | 681.4 KB, 12 files | 543.1 KB, 11 files |

On a deploy that changes only the app's own code, a returning browser keeps the three vendor chunks, 127.8 KB gzip, cached.

The built app under `vite preview` in Chromium (browser image, build-host): `/`, `/chat/agent/main/probe-session`, `/admin` and `/admin/models` loaded with no console error and no failed `/assets/` request (the preview proxies `/api` and the socket to a runtime that is not there, which the probe ignores); all 233 emitted chunks imported in one page with none rejected and no page error; the idle prefetch fetched the chat's chunks on `/admin` after the load event.

## Variants measured (all with the library cuts, compression off, build-host runner, before the rebase onto 19e47d7321)

| variant | entry first load gzip | chunks | under 2 KB | chat first load (files) | `/admin` first load |
| --- | --- | --- | --- | --- | --- |
| no vendor split | 414.6 KB | 317 | 174 | 1,048.3 KB (100) | 423.8 KB |
| vendor split, three plain groups | 423.5 KB | 269 | 125 | 1,041.7 KB (72) | 433.0 KB |
| vendor split, ordered groups | 424.0 KB | 269 | 125 | 1,042.1 KB (72) | 433.4 KB |
| ordered, min chunk 4,000 (chosen) | 427.4 KB | 188 | 39 | 1,054.6 KB (51) | 442.6 KB |
| ordered, min chunk 10,000 | 437.8 KB | 152 | 13 | 1,081.5 KB (42) | 455.3 KB |
| plain groups, min chunk 20,000 | 443.6 KB | 136 | 12 | 1,088.3 KB (35) | 457.7 KB |
| plain groups, min chunk 50,000 | 466.3 KB | 124 | 12 | 1,115.3 KB (29) | 473.7 KB |

The rows with a vendor split above still named `lucide-react`'s barrel (the gotcha below), so their extra 9 KB on the entry's first load is mostly icons that only lazy pages draw, not compression. With the barrel fixed, on 19e47d7321: minimum chunk 4,000 gave 423.6 KB, 232 chunks (81 under 2 KB) and the chat in 79 files; 8,000 gave 427.9 KB, 218 chunks (70) and the chat in 76 files, with `/admin` 12 KB heavier. 4,000 stayed. 27 of the 81 small chunks are single lucide icons of about 300 bytes gzip, which Rollup never merges at any threshold tried.

## Gotchas

- **Three plain vendor groups made a cycle** between `vendor` and `vendor-ui`: `vaul` and `cmdk` (vendor) import Radix (vendor-ui), and Radix's `react-remove-scroll` imports `tslib`, which had fallen into `vendor`. Adding `tslib` to the UI list fixes that case only. The fix that holds is ordering: a module a grouped module imports takes the importer's group or an earlier one (`assignVendorGroups`), which also places Rollup's `\0commonjsHelpers.js` with React and the app's `src/shims/*` with the packages that import them. `ui/src/test/vendor-chunks.test.ts` pins it.
- **Naming a module in `manualChunks` takes its static imports into the same chunk** (Rollup's `addStaticDependenciesToManualChunk`, which follows `module.dependencies`, not the bindings used). `lucide-react`'s ESM entry only re-exports (plus `export { index as icons }`), so naming it put every included icon, lazy pages' too, into `vendor-ui`: +83 KB before minification on every first load, and `@tanstack/query-core`'s barrel another 5 KB. Not walking through it was not enough; it must not be named either. `vendor-chunks.ts` now walks and names only modules Rollup keeps code of (`ModuleInfo.isIncluded`, settled by the time `manualChunks` runs), and the icons the entry uses stay in the entry's chunk. Finding it: the report's entry sources compared between a build with and without the split (`lucide-react` 55 KB against 142 KB).
- **`experimentalMinChunkSize` merges into the entry.** Rollup accepts loading unneeded code when a small chunk has no better neighbour, and the entry is loaded everywhere, so the entry grows with the threshold (3.4 KB at 4,000, 14 KB at 10,000, 20 KB at 20,000).
- **A lazily imported page can have no facade.** Index's chunk is also imported statically by other chunks, so Rollup gives it `facadeModuleId: null` and the dynamic import resolves to one of its exports. The report finds pages by `getModuleInfo(id).dynamicImporters`, not by facade.
- **A lazy dialog's first render in vitest can outlast `findByRole`'s second:** the first `import()` transforms the whole Markdown stack cold. `model-news-modal.test.tsx` imports `@/components/ModelNewsDialog` in `beforeAll` (the same cause as the 2026-10-19 UiCardEntry battery timeouts).
- `npx vite build` skips `npm run build`'s typecheck and eslint, which is what the measuring runs want; the final checks run them separately.

## Left, with sizes

- `page-filter-input.test.tsx` ("covers every row of the filter table") fails on main since d817f3c3f4 (the vault pages redesign): `HEADER_SEARCH_PAGES` has 16 pages and the test's table 15. Not this lane's; the whole UI suite otherwise passed (10,668 tests).
- The routing e2e specs give the same result on main and on the lane on a runner: 6 passed, 4 skipped without sign-in credentials, and 4 failed (two `admin-rows` Embedding Models cases, `app-shell` without a gateway, `mobile-shell`'s connect screen) on console errors from the dev server's proxy to the absent runtime.

- `vaul` (the phone drawers, about 20 KB gzip): in the entry only through `RowActionsMenu`'s drawer in the sidebar rows. The mobile-shell plan's lane is the natural owner (an internal plan).
- `OperatorInbox.tsx` (61 KB before minification) through `ShellCorner`: the bell's popover could load on first open.
- `zod` (132 KB before minification) through `site-assist/SiteAssistContext > schema.ts`.
- Two toasters mount in App: Radix toast (`ui/toaster`) and Sonner.
- The chat's first load still carries `panels-split` (react-resizable-panels, the workspace explorer and the tab panes, about 72 KB gzip) whether or not tabs are open. Lazy-loading it would add a step for a chat that opens with tabs, so it needs the preload `chatShowsTabsAtFirstPaint` could give.

## Coordination

The mobile-shell plan (proposed) says "Dynamic imports only, and no hand-made chunk table", because a table can pull one device's code into the other's chunk. `vendor-chunks.ts` is a table, but it groups only third-party code the entry imports statically, so once the phone shell is a lazy import its libraries leave the entry's graph and go with the shell chunk. The plan's line needs rewording to allow this, which is the coordinator's call.

## How to measure

`BUNDLE_REPORT=$PWD/.bundle-report npx vite build` in `ui/` on a runner (never on WSL) writes `bundle-report.md` and `.json`; `BUNDLE_REPORT_BASE=<old json>` compares. The browser probe used for this lane loaded `vite preview` in Chromium at `/`, `/chat/...`, `/admin` and `/admin/models`, recorded console errors and failed `/assets/` requests, which JS arrived before and after the load event, and then imported every emitted chunk in one page to catch evaluation-order errors.

## Curation follow-up

Quick corrections made: `dev-skills/ui-performance/SKILL.md` ("Bundle and chunks"). Obvious related nodes: an internal note (the cold-load section and the rules list), `engram/events/2026/09/2026-09-25-ui-cold-load-845.md`.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
