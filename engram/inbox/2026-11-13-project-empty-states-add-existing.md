# Project empty states: Add existing in place on Agents, Memories, Jobs and Workspaces, and no Switch

**Date:** 2026-11-13 (the night of 2026-11-12). The operator said yes to the Teams empty state's treatment for the other four pages, and to one size for the Flows config editor's footer.

## What the pages offer now

`ProjectScopedEmptyState` takes the row from the page (`actions`, and `makes` when the row leads with a New) and keeps only All projects' **Choose a project**. Switch to Default Project is gone everywhere, and Add... no longer leaves for the Project page. Each page renders `useAddExisting(kind, { makeWith, onAdded, returnFocus })`: `button` goes in the row (in `EMPTY_STATE_BUTTON_SIZE`), `sheet` outside the empty state (adding fills the list and the empty state goes).

- Agents: **New agent** (empty-state size) and Add existing.
- Memories: **New Memory Space** (the header's New: it copies the create prompt) and Add existing.
- Jobs: Add existing alone; jobs have no New (an agent starts one).
- Workspaces: **New workspace** (the create dialog, with the create guard) and Add existing.
- Teams: unchanged, now on the shared sheet.

## One sheet, a descriptor per kind

`components/projects/AddExistingSheet.tsx` (the old `AddTeamsSheet`, in the frame now at `components/FormSheet.tsx`, which the team sheets also use) and `components/projects/add-existing.ts` (`ExistingKind`: `read`, `add`, `note`).

- **Read, without moving the selector:** the items from what the page already lists (agents monitor, `memory_systems.list`, `workspace.list`, `job.list` with `limit: 1000` as the Project page's Jobs section reads), and each project's members from `project.members.list` (`readProjectMembership`, now exported from `useProjectLinks`), judged per project with the page's own rule: `isEntityInProject`, `memorySystemMatchesProject`, `projectResourceMatchesProject`. That is one call per project and kind (two for Memory Spaces and Workspaces, which need the agents' too). No client read gives every item with its projects in one call; this needed no runtime change. Teams read `teams.list` with no project.
- **Add:** `context_connections.bulk_update` "ensure" for agents, Memory Spaces and Workspaces (`linkPolicy: "use"` for the two, which the Project page offers first; Manage stays on the Project page and the item's Projects tab), with `public_write_confirmation_required` and `sandbox_target_confirmation_required` asked as `ProjectContextPanel` asks them (a `ConfirmationNeeded` the sheet shows, confirmed with the same request plus the flags), and a refusal shown in the runtime's sentence (the first issue's message). `project.link` for jobs and teams; a job is in one project, so adding one moves it, and the sheet's description says so.
- An agent's own Memory Space or Workspace is listed, marked "Follows its agent", and not offered.
- Pages read again by the runtime's `projects.updated` (`useProjectLinksState`), except Jobs, whose `useJobList` ignores it: Jobs passes `onAdded: refresh`. Teams invalidates its queries.

## Tests

- jsdom: `add-existing.test.ts` (reads per project, follows-agent, global, the sandbox confirmation round trip, a refusal's sentence, linkPolicy), `add-existing-sheet.test.tsx` (rows, marks, case-blind search, the empty list naming the page's New, confirm, refusal, the selector never asked to move), `project-scoped-empty-state.test.tsx`; the Flows footer in `flow-configs-entry-point-run.test.tsx`. Page tests that mock `ProjectScopedEmptyState` must export `EMPTY_STATE_BUTTON_SIZE` too (the pages build the Add existing button on every render).
- Browser: `ui/e2e/project-empty-states.spec.ts` on `dev-cards/gallery-project-lists.tsx` (`?page=agents|memories|jobs|workspaces&project=project-garden`): the four real pages over the shell's fake gateway, with a links table that `project.link` and `bulk_update` write and a `projects.updated` the gallery sends. The gallery has to answer `workspace.providers.list` with an array, or `ConnectStorageButton` throws ("providers.some is not a function") and the Workspaces page renders nothing; the spec's wait reports page errors, console errors and the page's text, which is how that was found.

## After review (same night)

An independent review found, and these commits fix:

- **The Jobs sheet closed itself.** It was drawn inside the empty state's branch, which every list reload leaves while `loading` is true (the 60 s poll, job, task and run events, its own `onAdded`), so ticks and refusals were lost. `JobSelector` now returns `withSheet(<PageShell>...)` in every branch: a fragment of the page and the sheet, so the sheet keeps one place in the tree. A page that renders the sheet must do the same in every return.
- **Reads per project are capped** at six in flight (`MEMBERSHIP_READS_AT_ONCE`), shared for the sheet's opening (`ReadContext.memberships`), and a project whose read fails is left out and named ("Could not read which agents are in Studio..."), not a failed list.
- **Jobs:** `listJobsPaged` now rejects on a failed `job.list` (it answered an empty list, which read as "no jobs"; `useJobList` already keeps what it showed on a rejection). The search goes to the runtime (`serverSearch`, after 250 ms of rest), and past 1,000 the sheet says "Showing the newest 1,000 of N".
- **A job's move** is asked first (`ask`: "Move this job to Garden?", each job and the project it leaves), and the success message offers Undo, which links each job back to its previous project.
- **After a partial failure** the outcome carries `added` and every refusal; the sheet lists them all, drops what went in from the ticks and reads the list again.
- Pages pass `returnFocus` (the header New; on Jobs the views strip) and `onAdded: reload` from `useProjectLinksState` (new `reload`: past the cache, not waiting for `projects.updated`, which the runtime sends with `dropIfSlow`). The toast names only what was added.

