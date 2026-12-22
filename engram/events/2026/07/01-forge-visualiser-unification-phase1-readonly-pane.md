# Forge → generic-visualiser unification: design + Phase 1 (read-only pane) (2026-07-01)

Operator wants the Forge catalogue to stop being a bespoke, querystring-triggered,
self-aware special case and become **just another right-panel visualiser** on the same
substrate `site-assist` and the preview panes already use. Full spec:
an internal plan.

## The substrate (already exists — forge is the lone hold-out)

Three generic channels, forge should consume all three instead of reinventing them:
- **Open** — `panel_command` (already opens flowdown + provider-approval cold from any
  chat). Verbs: enum in `plugin/src/tool-schemas.ts` (~837, "KEEP IN SYNC") + Set in
  `plugin/src/tools/workspace-files.ts:768`.
- **Awareness ("what's on screen/selected")** — the hidden `<!-- site-context: {json} -->`
  in-message marker (`site-marker.ts`), stripped from display by `message-converter.ts`.
  Site-assist deliberately moved OFF per-send `extraSystemPrompt` to this (cache-stable +
  lands in transcript). Forge today still uses `forgeContextBus` → a ~130-line prose
  `extraSystemPrompt` rider gated on `state.tool==="forge"` — to be retired.
- **"Is it open" (reopen toast/pill)** — the surface-presence registry
  (`plugin/src/rpc/surface-presence.ts`, `useSurfacePresence`) → standing
  `[Active surfaces: …]` line. Generic; forge just needs a descriptor.

## Decisions locked (operator, 2026-07-01)

1. **Generic** `panel.open({tool})` verb (not forge-scoped) — also finally pulls the
   preview panes into panel_command (they're opened by `workspace_preview`/`preview_url`
   today, outside it).
2. **Fully-chat commit** — remove the card commit buttons; main commits via the existing
   `agent_forge` tool (identical `createAgentFromSpec` pipeline as `agent.forge.commit`).
3. **Keep the thin `ForgePane`** — unify the plumbing, not the rendering (don't rebuild the
   gallery as a `host_site` page).
4. **Marker cadence** — coarse presence line every turn + fine marker only on selection
   change.
5. **Reload-restore from durable session metadata, not presence** (presence is ephemeral —
   dies with the socket). **The field already exists**:
   `sessionIndexSetCurrentPreview()` (`plugin/src/session-index.ts:623`) — "persist the wide
   preview the operator last had open on this session, so a fresh load can offer to
   re-open it", an explicit **O(1) UPDATE on the PK**. Forge adds a `{kind:"forge"}` variant
   to that same bag. No new mechanism, no heavy rehydrate (fold-confirmed against the
   `sessions.db` migration that killed whole-store reads). Retire `?forge=gallery` +
   `session_index.kind="forge"`.

## Phase 1 SHIPPED: ForgePane is now browse/select-only

`ui/src/components/right-panel/ForgePane.tsx` (2128 → 1257 lines). Removed the `blank` and
`building` modes, `ForgeDraftCard` + `DraftSkillBucket` + the blank-form
(extractSections/composeRoleBody), the **"Forge this"** and **"Create agent"** buttons, the
"Create new" gallery tile, the commit-request banner, all draft state/callbacks
(`commitDraft`/`startBuilding`/`startBlank`/`forgeFromTemplate`/previewOverrides/forging),
and the panel-command draft-editing cases (set_field/add_skill/remove_skill/suggest/
highlight/commit_request/start_building — now intentionally ignored). Kept: `gallery` +
read-only `preview`, the gallery filter/select verbs, and `forgeContextBus` publishing
(mode/filter/selectedTemplate; draft always null) so main still knows the selection for
chat-driven commit. Creation is now a chat action only (`agent_forge`). Verified: `tsc -b`
+ `eslint .` + `vite build` all green.

Contained to ForgePane.tsx — `RightPanel.tsx` passes only `onClose`, `onForge` was passed
by nobody, and `/agents/new` (the AgentForge full-page form + its `openForge(draft)`
sessionStorage handoff) is unreachable via navigation, so its now-vestigial building path
was left untouched (flagged for follow-up removal in the plan).

## Not yet done (later phases, per the plan)

`panel.open` verb; the marker-based awareness (retire forgeContextBus + the forge rider +
`forge.session.*` RPCs, and switch `forge-directive.ts` server-side to read the marker);
surface-presence descriptor for forge + type-agnostic reopen toast; `currentPreview`
`{kind:"forge"}` reload-restore; retire `?forge=gallery`; new-chat opens via the verb;
remove the dead `/agents/new` AgentForge page + `forge.*` editing verbs.
