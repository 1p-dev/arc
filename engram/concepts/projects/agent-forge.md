---
created: 2026-04-18
updated: 2026-07-24
---

# Agent Forge

Chat-driven agent creation flow for main. Forge now uses one server-side
creation pipeline for pick, craft, synthesise, and hybrid journeys; the right
panel is a browse/select visualiser and creation is driven through chat.

## Current architecture

- The panel is browse/select-only. The "Forge this", "Create agent", blank,
  building, and legacy editing verbs were removed from the UI surface; main
  commits by calling tools.
- Main can open the catalogue from any chat with
  `panel_command({ command: "panel.open", tool: "forge" })`.
- Forge is now a generic right-panel visualiser: open state is registered as a
  `forge` surface-presence descriptor, fine-grained selection awareness travels
  in the hidden `site-context` marker, and reload-restore uses
  `session_index.currentPreview`.
- `forgeContextBus` remains only as an imperative UI read source so the marker
  can be built without reintroducing render loops. The server-side
  `forge.session.state` rider and the old `/agents/new` wizard are gone.
- Main-only skills `forge` and `create-agent` are force-loaded for Forge sessions.
- Active UI modes are `gallery` and read-only `preview`.

The `?forge=gallery` querystring is still the New Agent bootstrap trigger for
now. It is the one deferred piece of the generic visualiser migration.

## Gallery delivery

The gallery no longer scans pack directories at runtime. Build-time artefacts
are committed and shipped:

- `plugin/templates/packs/_gallery-index.json`: UI tile summaries (inline
  avatar data) plus the rich text fields (strengths, capabilities,
  antiPatterns, skills, knowledgePaths) that the forge_templates search
  provider scores and renders. (The build-time `CATALOGUE.md` was retired
  2026-07 — the same per-template sections are now rendered per-hit at
  search time by `renderTemplateSection` in `plugin/src/forge-templates.ts`,
  and skills-sync scrubs the stale companion copy from deployed gateways.)

`plugin/scripts/build-gallery-index.mjs` regenerates it. `plugin/scripts/build.mjs`
runs it before the normal build, so Docker builds pick it up. After editing any
pack, run `cd plugin && npm run build:index` and commit the regenerated index.

Main does the real matching. The UI's search is deliberately shallow substring
matching. For a broad ask, main runs a verbose forge_templates search
(`context_search({ keywords, providers: { forge_templates: 20, fts5: 0,
skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true })`),
reasons over the returned full sections, and emits
`forge.gallery.filter({ templateIds })`; for a named template it can emit
`forge.select_template({ templateId })` directly to preview.

The gallery search field now lives in the ForgePane header and shares one
`ForgeFilter.query` with agent-driven narrowing. Server-baked `searchText`
summaries give the UI bounded fuzzy search without runtime pack reads; structural
agent narrowing remains a separate clearable template/domain filter.

Registry shapes (`runtime/src/agents/template-registry.ts`): `AgentTemplate` (full — body,
knowledge content, avatarDataUrl; used by preview + the commit path via
`getTemplate`/`loadTemplates`, module-cached), `AgentTemplateSummary` (the
gallery-index entry: tile fields + searchText + the rich text fields +
`searchKeywords`), and `ForgeTemplateLite` (avatar-free projection served by
`listTemplatesLite()` — path+mtime-keyed ~150KB cache for bundled entries, live
avatar-free user-template scan per call, torn-read serves last-good and never
warms the heavy caches). Template search runs entirely on the lite shape.

Relevance layers in `plugin/src/forge-templates.ts`: field-weighted scorer
(title/name/id=5, `searchKeywords` aliases=4, description/strengths/category/
domain=3, capabilities/skill slugs=2, skill-desc/antiPatterns/channel=1) with a
primary-field gate (waived by `relaxed`), a small `SYNONYMS` map, and inline
BM25-style IDF (`buildIdf` — per-token document frequency over the live corpus
downweights common tokens; gate/coverage stay on raw hits). Every pack's
`template.yaml` carries `searchKeywords` (8–14 lowercase operator-language
aliases; writing bar in `synthesise-peks`). Matching knobs, in order: the pack's
`searchKeywords`, `SYNONYMS`/field weights, the forge SKILL.md prompt.

## Unified Creation Pipeline

Every creation path now funnels through `createAgentFromSpec(spec, ctx)`.
Thin callers build an `AgentSpec` and delegate:

- `agent.forge.commit` for the UI/RPC path.
- `agent.createFromTemplate` for legacy/template callers.
- `agent_forge` for the conversational LLM tool.

The orchestrator derives ids, resolves a `PackSourceHandle`, verifies untrusted
packs before minting, calls the inner `agent_create` primitive, and applies the
pack through `applyPackToAgent`. That layering seam owns ROLE, workspace-local
skills, prompt config, tags, avatar, welcome files, owner seed, example prompts,
and refresh nudges. No path should create a blank shell.

`AgentSpec.source` is a tagged union for bundled, synthesised, remote, and
manual sources. `sourceTemplateId` remains back-compat sugar for bundled packs.
Remote pre-built marketplaces are deferred; live "unlimited" creation comes
from `synthesise-peks` producing a local pack dir.

Pack skills for newly forged agents are installed into the agent's own
`<workspace>/skills/` directory, not the shared global skills directory. Skill
resolution is workspace-first, then role/custom/global/bundled, so `NOTES.md`
accumulates per agent instead of co-mingling pack-skill experience across
agents. Existing tenants can keep global pack skills because the resolver still
falls through.

Packs should not force-load generic persona/Core skills. Template identity
lives in `ROLE.md`; pack skills should be hinted and loaded only when their
non-obvious knowledge is needed. The June 2026 purge removed most re-teaching
persona bodies and kept only a small set with concrete domain specifics.

## Project inheritance

Creation resolves its Project before any side effect. `agent_forge` calls
`resolveCreationProjectIds({ projectId: p.project_id, sessionKey })`
(the gateway's project store, `resolveCreationProjectIds`, reached through
`player-one/plugin-sdk/projects`) and passes the result to
`createAgentFromSpec` as `ctx.projectIds`, so a new agent and its canonical
Workspace land in the creating chat's Project unless `project_id` overrides it.
`AgentForgeInput` exposes `project_id` as "Project id or exact name. Defaults to
the current chat's project."

That inheritance is only ever as good as the creating chat's own stamp. The
Agents page **New agent** button mints its Forge session key client-side
(`agent:main:aa:<uuid>`) and navigates straight to
`/chat/agent/main/aa/<uuid>?forge=gallery`. A URL that already carries a session
key never passes through the blank-chat Project assignment in
`AgentRuntimeProvider`. Before 2026-07-19 nothing else stamped it, so the chat
fell back to Default Project and `agent_forge` faithfully inherited the wrong
one, linking both the agent and its canonical Workspace there.

`ui/src/lib/agent-forge-session.ts` now owns that flow. `startAgentForgeSession`
stamps the key through `session_index.assignInitial` first (only when
`projectsEnabled`), then resets the chat, then fires best-effort
`forge.session.activate`, then navigates. The ordering is the contract:

- Assignment is fail-closed. If `session_index.assignInitial` rejects, the helper
  throws before anything is reset or navigated, and `ui/src/pages/Agents.tsx`
  raises a "Could not start Agent Forge in this Project" toast.
- Activation stays best effort, because the Forge page retries activation on
  mount.

Pack first-meeting chats carried the same pre-minted-key risk: `agent_forge`
handed back `agent:<id>:aa:welcome` with no Project of its own. It now calls
`assignInitialSessionProject(welcomeSessionKey, projectIds[0])`
(`runtime/src/sessions/session-project-change.ts`) before building `welcomeUrl`. If that
throws after the agent already exists, the tool still returns `chatUrl` and
`agentUrl`, adds `warnings: ["The agent was created, but its first-meeting chat
could not be assigned to the Project. Use the regular chat link instead."]`, and
deliberately omits `welcomeUrl` rather than hand over an unscoped link.

`assignInitialSessionProject` is an initial stamp only. It throws
`session_already_started_use_set_project` when the session already has messages,
tokens or first/last text and is pointed at a different Project, and it skips the
skill-state clear and moved-chat notice precisely because no prior Project
context has been used. Existing chats must move via `changeSessionProject` /
`session_index.setProject` instead.

### Skill contract for the destination

`create-agent` and `forge` both require the creating agent to call
`project_current({})`, name that Project as the proposed destination so the
operator can correct it (the web header selection is not the chat's source of
truth), pass the confirmed id explicitly as `project_id`, and verify the outcome
with `project_membership({ action: "list", entity_type: "agent", entity_id:
"<agentId>" })`, repairing and re-checking before hand-off. Access questions ride
in the same bundled ask, before the go-ahead, never as a separate interview:
primary memory, existing shared Workspaces and Memory Spaces, and required saved
accounts, API keys or credentials, with named options inspected through
`context_connections({ action: "inspect", project, kind: "workspaces" |
"memory_spaces", membership: "all" })` and never a request for secret values in
chat.

The resource split is the part that goes wrong if left implicit:

- The agent's canonical Workspace and primary Memory Space follow its Project
  membership automatically. Do not create separate direct links for either.
- Newly agreed shared Memory Spaces or standalone Workspaces are Project-wide
  connections made with `context_connections({ action: "bulk_update", project,
  membership_action: "ensure", link_policy: "use" | "manage", connection_scope:
  "project" })`, not private grants to this one agent. Say so to the operator.
- Vault stays a separate least-authority grant through `vault-use` and
  `oc_vault`. Sandboxed and passthrough agents get no Vault at all: each external
  action becomes a narrow broker-backed tool via `tool-author` or
  `manage-sandbox-tools`.

The Step 6 hand-off check closes the loop with `context_connections({ action:
"preview", project, agent_id })` and expects nothing from an unrelated Project.

`tests/unit/agent-forge-project-setup-skill.test.ts` pins this as static
skill-text assertions, so rewriting either SKILL.md without the
`project_current` / `project_membership` / shared-context / credentials language
fails the suite. `tests/unit/agent-forge-project-session.test.ts` covers Project
inheritance and welcome-session stamping including the post-create warning path;
`ui/src/test/agent-forge-session.test.ts` covers assignment ordering, fail-closed
assignment and best-effort activation.

See [[projects]] for the membership primitive,
[[project-knowledge-and-context-access]] for the `context_connections`
effective-access rules, [[session-index]] for the `session_index.projectId`
mirror these stamps write, and an internal note for the separate credential grant.

## Journeys And Pack Files

- **Pick:** uses a bundled pack.
- **Craft:** writes a ROLE from `roleBody` and only references globally
  resolvable skill names.
- **Synthesise:** reuses `synthesise-peks`; `materialisePack` runs a fail-closed
  `scan_skill.py` gate for untrusted pack dirs before minting, so a rejected
  pack leaves no orphan agent.
- **Hybrid:** not a merge engine. It is synthesis with existing packs as seed
  material. `forge_pack_open(packId)` exposes bundled pack dirs/manifests read
  only so the synthesiser can distil them by judgment.
- **Pick plus branch synthesis:** when a pack fits the craft but the operator
  names a specialised niche the pack does not cover, forge from the pack and
  synthesise one branch PEK for the gap. Do not paper over substantive domain
  gaps with a shallow `KNOWLEDGE/` file written from the agent's recall.

A minimal pack: `template.yaml` (id/title/description/domain/category + optional
name/emoji/strengths/capabilities/antiPatterns/credit/sandbox/channel/owner/
searchKeywords), `ROLE.md` (top-level `#` sections), `skills.yaml`
(`forceLoaded: [<craft>-core]`, no hinted), optional `avatar.webp` (~96×96),
per-pack `skills/<slug>/SKILL.md` bodies, `KNOWLEDGE/`, and `tools.yaml`
(surfaced as `pendingTools`, installed via `tool-author`). After any pack change:
`cd plugin && npm run build:index`, commit the regenerated index.

Pack-root optional files:

- `welcome-pek.md`: copied into the agent workspace and surfaced as
  `/chat/agent/<id>/aa/welcome`, where the UI hidden-kickoff starts the first
  meeting. This is separate from sandbox `ONBOARDING.md`.
- `example-prompts.md`: one prompt per blank-line paragraph. Copied into the
  workspace unless `AgentSpec.examplePrompts` supplies spec-owned prompts.

Non-sandbox forged agents may receive `AgentSpec.ownerProfile`, appended once
to `USER.md` as "About the owner". Owner facts must not be written to
customer-facing sandbox agents. The 2026-07-01 `AgentForgeInput` schema split
bug made `ownerProfile` unreachable to the model until fixed; always inspect
the exposed tool schema before blaming model adherence.

## Preview surface

Forge preview is an orbiting constellation, not the older masonry board.
`ForgePane` delegates preview rendering to `ForgeOrbitPreview` and shared
preview model helpers.

- A central identity node is surrounded by detail cards connected with
  hand-drawn dashed lines. Distinct role sections stay separate; same-type
  skills/knowledge cluster into count cards.
- Orbiting cards are plain CSS-rotated elements with counter-rotation so they
  stay upright. Do not make the orbiting cards framer-motion `layoutId`
  elements inside the rotating ring; live ancestor rotation defeats layout
  projection and leaves tilted cards.
- Promotion/demotion animation runs on the non-rotating centre layer by
  measuring the clicked card's `getBoundingClientRect`.
- The idle spin is CSS keyframes only, not React state or forgeContextBus
  updates, to avoid frame-by-frame render loops.
- Mobile and reduced-motion use static/stacked fallbacks.

Skill title formatting still treats slug-like frontmatter names as ids and
humanises the slug, preserving common tokens such as TikTok, SEO, GA4, LinkedIn,
and RevOps.

## Files of record

- `plugin/index.ts`: Forge session RPCs, directive builder, compatibility RPCs.
- `plugin/src/forge/create-agent-from-spec.ts`: unified orchestrator.
- `plugin/src/forge/agent-spec.ts`: `AgentSpec` and pack-source handles.
- `plugin/src/forge/pack-source.ts`: bundled/synthesised/remote/manual
  materialisation seam.
- `plugin/src/forge/apply-pack.ts`: ROLE, skill, welcome, owner, prompt, tag,
  avatar, and example-prompt layering.
- `plugin/src/tools/agent-forge.ts`: conversational forge tool, creation Project
  resolution, and welcome-session stamping.
- `resolveCreationProjectIds` (gateway, `runtime/src/projects/`, via `player-one/plugin-sdk/projects`):
  the creation-target resolver shared with the other creation tools.
- `runtime/src/sessions/session-project-change.ts`: `assignInitialSessionProject` (initial
  stamp) and `changeSessionProject` (move an existing chat).
- `runtime/src/gateway/server-methods/session-index.ts`: `session_index.assignInitial` and
  `session_index.setProject` gateway methods.
- `plugin/src/tools/forge-pack-open.ts`: read-only pack opener for hybrid
  synthesis inputs.
- `runtime/src/agents/template-registry.ts`: template and pack loading.
- `plugin/scripts/build-gallery-index.mjs`: gallery index and catalogue builder.
- `plugin/skills-agent/main/forge/SKILL.md`: main's Forge behaviour skill (the
  former co-located ARCHITECTURE.md and generated CATALOGUE.md are both retired;
  engineering detail lives here in engram).
- `plugin/skills-agent/main/create-agent/SKILL.md`: non-gallery agent creation.
- UI-facing RPCs: `agent.templates.list` (pre-built summaries) and
  `agent.templates.get` (full template for preview/commit), registered in
  `plugin/index.ts`.
- `ui/src/lib/agent-forge-session.ts`: Agents-page Forge session start; stamps
  the Project before activation and navigation.
- `ui/src/pages/Agents.tsx`: **New agent** entry point and failure toast.
- `ui/src/monitors/projects.ts`: `assignInitialSessionProject` /
  `stampSessionProject` gateway wrappers.
- `ui/src/components/right-panel/ForgePane.tsx`: gallery and read-only preview.
- `ui/src/components/right-panel/ForgeOrbitPreview.tsx`: orbit preview surface.
- `ui/src/components/right-panel/forgePreviewShared.tsx`: shared preview model.
- `ui/src/lib/welcomeSession.ts`: welcome hidden-kickoff path.
- `ui/src/monitors/agents.ts` and `ui/src/monitors/skills.ts`: refresh after
  Forge commit.

## History

- 2026-04-18: Chat-driven, server-published Forge architecture established.
- 2026-04-19: Build-time gallery index, catalogue, deterministic commit fixes,
  pack skill metadata, and event refresh shipped.
- 2026-04-20: Preview override buffer added and legacy building mode purged.
- 2026-04-23: Preview surface switched to masonry cards with fixed-height
  headers, primary-skill emphasis, slug-safe skill title formatting, and a
  larger avatar/header balance.
- 2026-04-23: Preview overrides now update the live preview and published
  selected-template summary, not just the eventual commit payload.
- 2026-06-29: Forge pack skills became workspace-local for new agents, and
  generic force-loaded persona skills were purged from template packs.
- 2026-06-30: Unified creation spine shipped: `AgentSpec`,
  `createAgentFromSpec`, `materialisePack`, `applyPackToAgent`, and
  `agent_forge`; verified on dev-host with a fully layered travel-agent worker.
- 2026-06-30: Welcome first-meeting, owner-seed, tier memory rule, live
  synthesis verify gate, and hybrid-as-synthesis shipped and released in the
  working `v0.3.51` tag; v0.3.50 failed from an unrelated stale acpx lockfile.
- 2026-06-30: Forge v2 live-verified on k8s `tenant.example.com`: welcome meeting,
  clean/bad synthesised pack gates, workspace skill install, and welcome URLs.
- 2026-07-01: dev-host journey matrix verified; owner-seed schema bug identified as
  a tool-schema split and fixed; agent-level `example-prompts.md` seeding
  shipped and live-verified.
- 2026-07-01: ForgePane Phase 1 visualiser unification shipped: browse/select
  only, no card commit buttons or blank/building modes.
- 2026-07-01: Phase 2/3 visualiser unification shipped: `panel.open`, first-
  principles forge/create-agent skill pass, surface presence, site-context
  marker awareness, `currentPreview` reload-restore, and dead wizard/editing
  verb removal.
- 2026-07-01: Orbit preview redesign shipped in source, plus new-agent
  bootstrap/first-send fixes, per-agent `skills.files` preview, and unified
  catalogue search.
- 2026-07-02: CATALOGUE.md retired for a verbose/relaxed forge_templates
  context_search (lite avatar-free search path, capped agents provider,
  searchKeywords aliases + inline IDF); the co-located ARCHITECTURE.md dev note
  was folded into this doc and removed from the shipped skill dir.
- 2026-07-01: Pick-plus-branch-synthesis guidance added for niche gaps, and
  PEK reforge became an LLM skill with a fixed write-only allowlist rather than
  a coded reapply-pack tool.
- 2026-07-19: Forge Project inheritance fixed end to end. The Agents page stamps
  its pre-minted Forge session with `session_index.assignInitial` before
  activation or navigation (fail-closed), `agent_forge` stamps the fixed
  `agent:<id>:aa:welcome` chat before returning `welcomeUrl` and drops the link
  with a warning if that fails, and the `create-agent` / `forge` skills gained
  the `project_current` -> confirm -> `project_id` -> `project_membership`
  contract plus the bundled shared-context and credentials ask. Shipped as
  `fix(agents): keep forge creation in current project`. Full detail:
  an internal note.
