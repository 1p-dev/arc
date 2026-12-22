# Forge unification Phase 3 — marker awareness, presence, currentPreview, dead-code removal (2026-07-01)

Completes the deferred phases of the forge→generic-visualiser unification
(plan: an internal plan). Continues
[Forge visualiser Phase 2](01-forge-visualiser-phase2-leadin-and-first-principles-skills.md) (panel.open +
skills) and [Forge visualiser Phase 1](01-forge-visualiser-unification-phase1-readonly-pane.md) (read-only pane).
Mapped every seam first with 4 parallel research agents. All builds green (UI tsc+eslint+vite,
plugin esbuild).

## A — Forge as a presence surface
`plugin/src/surface-presence.ts`: added a `forge` descriptor (registry-only, not
entry-worthy) + `"forge"` in `RPC_ATTACHABLE_SURFACES`. `ui/src/hooks/useSurfacePresence.ts`:
`PresenceSurface | "forge"`. `ForgePane` calls `useSurfacePresence(sessionKey, "forge")` on
mount (key from the chat URL). So an open catalogue shows in the standing `[Active surfaces:]`
line.

## B — Awareness via a hidden site-context marker (retire the server rider)
The site-context marker is **never processed server-side** — it rides inline in the message,
`message-converter.ts` strips it from display, and the agent reads it because `ui-assistant`
(force-loaded on webchat) + the forge skill teach it to. So forge awareness now = a
`<!-- site-context: {surface:"forge", mode, filter, selectedTemplate} -->` marker appended to
the send in `ChatArtifactWorkspace.tsx transformUserMessage` (reusing the `site-context:` key so
the existing strip regex covers it; `displayText` keeps the composer echo clean). **Kept
`forgeContextBus` as the imperative read source** — feeding forge state reactively into the memo
reintroduces the documented page-freezing render-loop. Deleted: the ~115-line extraSystemPrompt
forge rider, the `forge.session.state` RPC (`agent-management.ts`), `ForgeSessionState` +
`forgeSessionStates` + the dynamic half of `buildForgeSessionDirective` (`forge-directive.ts`
now = the in-memory `isForgeSession` flag + a static "read the two files + the marker"
directive), and the ForgePane `forge.session.state` emission. `forge` SKILL.md updated (rider →
marker).

## E — Remove the dead AgentForge wizard + the legacy editing verbs
Deleted `ui/src/pages/AgentForge.tsx` + its `/agents/new` route (`App.tsx`). Removed the
sessionStorage draft handoff + blank-card bootstrap effect + `openForge`/`updateForgeDraft`/
`setForgeDraft`/`forgeDraft`/`AgentDraft*`/`EMPTY_AGENT_DRAFT` from `RightPanelContext`; narrowed
both `ForgeMode` types to `"gallery" | "preview"` and the `ForgeCommand` union to the 4 browse
verbs. Stripped the 7 editing verbs (`set_field`/`add_skill`/`remove_skill`/`suggest`/`highlight`/
`commit_request`/`start_building`) from the `panel_command` enum + `PANEL_COMMANDS` Set +
`FORGE_DRAFT_FIELDS`/`FORGE_HIGHLIGHT_SECTIONS` + their validators + the UI `handleToolEvent`
dispatch. The pane is now purely browse/select; creation is always `agent_forge`.

## D — Retire the durable `kind="forge"` brand (partial)
`forge.session.activate/deactivate` no longer write `session_index.kind="forge"` (kept the
in-memory `forgeActiveSessions` flag for skill force-loading + the "New Agent" title). Reload
awareness moves to `currentPreview` (C). **Deferred (transparent):** fully swapping the
`?forge=gallery` querystring for a new New-Agent trigger — it works, it's the highest-risk
lowest-value change, and the now-dead `Index.tsx` `persistedSessionKind==="forge"` path is
harmless (kind is never "forge" anymore).

## C — Reload-restore via `session_index.currentPreview`
`session-index.ts sessionIndexSetCurrentPreview` guard widened to persist `{kind:"forge"}` (it
has no url/path, so it was silently cleared before). `ChatArtifactWorkspace` persist effect
records `{kind:"forge", templateId}` while `state.tool==="forge"`; the on-load reopen toast gains
a `kind==="forge"` branch that re-opens the catalogue (openForgeGallery + activate) — the same
"This session had a preview open · Re-open?" affordance previews get.

## Net
The forge catalogue is now a first-class right-panel visualiser on the shared substrate:
opened via `panel.open` from any chat, tracked as a presence surface, awareness via the
site-context marker, reload-restore via currentPreview, and read-only (creation = `agent_forge`).
Deployed to dev-host. Only deferred item: the `?forge=gallery` → verb swap for New Agent.
