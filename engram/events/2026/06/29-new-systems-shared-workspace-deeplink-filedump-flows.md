---
date: 2026-06-29
topic: new memory systems now land in a shared "Memory systems" workspace (migration-free); a /manage/memories/:slug deep-link route; and the create + attachment skills now route file dumps through the user/ zone
---

# New systems → shared workspace + deep-link route + file-dump flows

Continues [2026-06-29-engram-sleep-zone-aware-and-skill-notes-injection.md](29-engram-sleep-zone-aware-and-skill-notes-injection.md). Live on dev-host. Updates an internal plan (see its Status section).

## v2 placement, but only for NEW systems (commit cf60f68a)

Operator's call: "place new systems properly now, migrate legacy later." Done **migration-free** because the registry is path-based — `workspace_path` and `system_root` differ per row, so new and legacy coexist with no schema change and no folder moves.

- `ensureMemorySystemsWorkspace()` ([workspace-manager.ts](../../../../plugin/src/tools/workspace-manager.ts)) — a pinned, shared **"Memory systems"** workspace at `~/.openclaw/workspaces/memory-systems/`, ensured at boot ([boot/init.ts](../../../../plugin/src/boot/init.ts)), reusing `ensureNamedWorkspaceForLocalPath` + `workspaceSetPinned`.
- `memory_system_create` ([memory-system-create.ts](../../../../plugin/src/tools/memory-system-create.ts)): with no explicit `workspace_path`, new systems go there instead of under the **creating agent's** workspace (the old default was the caller's `workspaceDir`). `owner_agent` drives access/ownership, **not** location.
- **Deviation from the plan's design:** kept the `memories/<slug>` infix (→ `memory-systems/memories/<slug>`), NOT the top-level `memory-systems/<slug>` originally drawn. Reason: the existing scanner walk (`<ws>/memories/*`), trash path, and Files tab all work with zero changes. Verified the shared workspace is created + pinned on dev-host.
- **Still deferred:** agent **primary** memory → `<agent-ws>/memory` (core-agent-memory still uses the old per-agent placement), and migration of legacy systems (move + re-register, **preserving Fold bindings — `register` RPC nulls `fold_project_id`/endpoint/token**).
- Couldn't self-test the end-to-end create (the create tool is agent-invoked, not an RPC; `operator.ask` is agent→operator, the wrong direction). Infra verified; placement is deterministic on the unchanged downstream.

## Deep-link route (commit 3fc571b9)

`/manage/memories/:slug` opens one system directly — [Memories.tsx](../../../../ui/src/pages/Memories.tsx) drives selection from `useParams().slug` (was local `selectedSlug` state); cards + Back `navigate()`. Route added in [App.tsx](../../../../ui/src/App.tsx). So an agent can link an operator straight to their system. Documented in [web-ui-pages/SKILL.md](../../../../plugin/skills/web-ui-pages/SKILL.md) (route table + deep-link quick-ref). First-principles: `web-ui-pages` is the **single route authority** — I reverted a duplicate I'd added to `ui-memories`, leaving only a pointer. Also: **Memories** moved first in the Manage menu, Workspaces last (Sidebar + MobileMenuSheet).

## File dumps now route through zones (commit 2d32ced6)

- **`memory-system` (create) skill:** Turn-2 now asks the simple, forward-looking question — *"Are you going to be dropping a lot of files in here — exports, PDFs, a whole folder?"* — and wires it: yes → a `user/` space tidied **once per drop then left alone**; a connected folder they never want touched → an `untouched` mount. Turn-4 points dropped files at `user/` in WRITE.md. Operator-facing wording stays jargon-free (no "zone"/"organize-once"); zone names are LLM-only hints.
- **`attachment` skill:** Path A (build a memory space from an upload) no longer assumes *create* — it runs `memory_system_list` and asks *"a fresh space just for this, or one you already keep?"*. Big/self-contained dump → its own space (own search scope + tidy-once `user/`); extension of existing knowledge → the existing system, skip to `memory-building`.

## Session conventions reconfirmed

Scoped commits only (`git commit --only -- <paths>` — shared tree, other sessions editing runtime/coding-harness/site-admin/acpx-setup); stay on `main`; push before remote deploy (`deploy-remote.sh dev-host <ui|plugin>` builds origin/main on the host); tsgo for plugin typecheck (one pre-existing `acpx-setup.ts` error is another session's, ignore); the operator drives commit/push/deploy timing.
