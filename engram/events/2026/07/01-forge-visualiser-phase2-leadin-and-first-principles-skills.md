# Forge unification Phase 2 — agent-openable lead-in + first-principles skills (2026-07-01)

Continues [Forge visualiser Phase 1](01-forge-visualiser-unification-phase1-readonly-pane.md) (Phase 1 = ForgePane
read-only). Phase 2 makes the catalogue **agent-openable from any chat** and fixes the
stale skills the operator flagged ("when i click new agent i see the old forge... the
skills are probably not updated").

## `panel.open` generic verb (operator decision: generic, not forge-scoped)

- `plugin/src/tool-schemas.ts` — added `"panel.open"` to the `command` enum + a `tool`
  param (`enum:["forge"]`). Reframed the description: the forge pane is read-only
  browse/select, creation is the `agent_forge` tool, the forge.* editing verbs are legacy
  no-ops.
- `plugin/src/tools/workspace-files.ts` — added `"panel.open"` to the `PANEL_COMMANDS` Set
  (kept in sync with the enum).
- `ui/src/components/chat-artifacts/ChatArtifactWorkspace.tsx` — extract the `tool` arg;
  `case "panel.open"` opens the forge catalogue (`openForgeGallery()` + `forge.session.activate`)
  when `tool:"forge"` and it isn't already open. So main opens the catalogue from ANY chat via
  `panel_command({command:"panel.open", tool:"forge"})` — the way it surfaces a preview. (The
  forge.* verbs already self-bootstrapped the pane via `ensureForgeOpen`; this is the clean,
  intentional opener.)

## First-principles skill pass (operator: "use first principles on these skills")

Ran `skill-first-principles`: a skill stores the platform-specific WAY (what's available, how
to use it, the goal) — not tutorials on what the model already knows.

- **`forge` SKILL.md rewritten lean: 380 → 96 lines.** Cut the ASCII sketch, the dead
  AgentDraft field table, the per-mode behavioral tutorials, example dialogues, and the
  bad/good-pattern lists (all things a capable model already does). Kept the real specifics:
  read-only + `agent_forge` contract, `panel.open` lead-in, **CATALOGUE.md is the only
  matching surface** (filter with `templateIds`, never `query`/`context_search`; pivot →
  `back_to_gallery` first), the don't-mass-create-a-roster judgment, and the
  `skill-marketplace`-before-create offer. Editing verbs documented as legacy no-ops.
- **`create-agent` SKILL.md**: collapsed the duplicated forge-pane mode-behavior section to a
  pointer at the `forge` skill + the create-specific decisions (selected id = the `pack`;
  never ask agent id; skill-fit pass; sandbox questions bundled; create only on go-ahead).
  Reconciled every "press Forge this / Create agent" reference to chat-commit via `agent_forge`.

Skills refer to each other by NAME (per skill-first-principles), not path.

## Kept for now (works) / still to do

Kept: `forgeContextBus` → extraSystemPrompt rider for selection awareness; `?forge=gallery`
for the New Agent button. Deferred (per the plan (an internal plan)):
marker-based awareness (retire forgeContextBus + rider + `forge.session.*`, switch
`forge-directive.ts` to read the marker); surface-presence descriptor for forge +
type-agnostic reopen toast; `currentPreview` `{kind:"forge"}` reload-restore; retire
`?forge=gallery`; remove the dead `/agents/new` page + the forge.* editing verbs.

Builds: plugin (esbuild + skills-index regen) + UI (`tsc -b && eslint . && vite build`) both
green. Deployed to dev-host (`deploy-remote.sh dev-host all`).
