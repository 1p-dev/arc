# New chat under All projects opens a project chooser in the page

Frank (2026-11-16): "+ new chat should not disappear when 'all projects' is selected when click it it opens the project selector in the main content window for you to choose which project".

## What it does now

- The sidebar's pinned New chat row (`ui/src/components/sidebar/Sidebar.tsx`, `newChatRow`) shows in every scope. Under All projects it links to `/new-chat` (`NEW_CHAT_PROJECT_ROUTE` in `ui/src/lib/project-routes.ts`) and names no agent, since the chat takes the chosen project's agent choice. With a project selected it is exactly as before: `/` or `/chat/<agent>`, with `resetChat`.
- `/new-chat` is `ui/src/pages/NewChatProject.tsx`: `PageShell`, a `PageHeader` titled New chat, and the project picker's own list (`ProjectPickerPanel` with `layout="page"`, a `shadow-surface` card at `max-w-xl` whose height is its rows', so the page owns the scroll, and a `footer` slot holding New project). There is an empty state when there are no projects (New project) and a loader while the scope is unresolved. Without Projects the page redirects to `/`.
- Choosing a project calls `clearSession()`, `setSelectedProjectId(id)` and `navigate("/")` in one event. The sidebar therefore switches to the chosen project. This is the same switch as the other pages' Choose a project button (`ProjectScopedEmptyState`, `setAllProjects(false)`) and the blank-chat rule.
- Creating a project from there uses `CreateProjectDialog`, which switches to the new project and opens its setup chat itself.

## Gotchas found on the way

- **Ordering against the blank-chat rule.** `ProjectProvider` turns All projects into the last concrete project on any fresh blank-chat location (`blankChatLocationKey`). The scope update must come before the navigation, in the same event. The provider then sees the chosen project already in `desiredScope` and keeps it. `new-chat-project-chooser.test.tsx` pins this with the real provider.
- **Never call `resetChat` after switching project in the same handler.** Its `setSelectedAgentId` closes over the old scope key, so in All projects it writes `"main"` into the All-projects agent choice (`__all_projects__`). Call `clearSession` instead, so the chat open before does not paint for a frame on the blank one (Sonnet review).
- **A new top-level UI route needs four things:**
  - `/new-chat` added to `KNOWN_UI_ROUTE_PREFIXES` in `runtime/src/gateway/control-ui-routing.ts`. The gateway and the generated nginx map answer 404 otherwise, and `ui/src/test/known-ui-routes.test.tsx` holds the two in step.
  - The tab title in `UNLISTED_PAGE_LABELS` (`ui/src/lib/document-title.ts`).
  - The curated rows in `scripts/docs/generate-ui-routes.py`.
  - The `web-ui-pages` and `ui-assistant-sitemap` rows.
- **Left alone:**
  - The phone's bottom bar (`ui/src/mobile/BottomBar.tsx`) still sends the Chat tab to `/dashboard` under All projects. Its comment ("The desktop hides New chat there") is now stale. That is the mobile lane's file, and it could send the tab to `/new-chat`.
  - `docs/technical/reference/ui-routes.md` was already behind its generator before this change, so it was not regenerated here.

## Screens

`ui/dev-cards/gallery-new-chat-project.html` draws the page beside the real sidebar over the shell gallery's stand-in gateway (`?theme=dark`, `?projects=<n>`, `?empty=1`). `gallery-new-chat-project.shoot.mjs` shoots the chooser, the blank chat after a pick (with the sidebar on the chosen project) and the empty state, in light and dark, on desktop and at 390 px.
