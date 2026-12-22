# Forge orbit preview redesign + New-Agent / skills.files / catalogue-search fixes (2026-07-01)

A UI-focused session on the forge preview surface. Continues the
forge→generic-visualiser arc
([Forge visualiser Phase 3](01-forge-visualiser-phase3-marker-presence-removal-complete.md)): the
read-only ForgePane preview got a full visual redesign, plus three adjacent
fixes (New-Agent open flow, per-agent skills preview, catalogue search). All
builds green (UI tsc+eslint+vite; plugin typechecked via
`ui/node_modules/.bin/tsc -p plugin/tsconfig.json` since the plugin has no local
tsc and its esbuild build skips types).

Commits: `cdac43be` (initial orbit), `c36ce697` (catalogue search + orbit polish +
New-Agent fixes), `b966d98d` (search-in-header + filter unify), `bab8a52d`
(skills.files fix), and the redesign commit that ships this note. First four were
deployed to dev-host; the redesign (white cards / icons) is committed but NOT yet
deployed (operator: "no need" for now).

## Orbit preview — masonry → orbiting constellation
`ui/src/components/right-panel/ForgeOrbitPreview.tsx` (new) + `forgePreviewShared.tsx`
(new: extracted types/themes + `buildOrbitPanels`, the single model feeding both
the desktop orbit and the mobile stacked fallback). ForgePane's preview mode now
delegates to it; ~300 lines of masonry + duplicated helpers removed.

Design: a central identity node (avatar + name + description) with each detail
section (`buildOrbitPanels`) orbiting as a card, tethered by hand-drawn (rough.js)
dashed connectors. Same-type sections (skills, knowledge) cluster into one `×N`
card; distinct role sections stay separate.

**The load-bearing decision — why the animation is split the way it is.** The
orbiting cards render TILTED if they are framer-motion `layoutId` elements inside
the continuously CSS-rotating ring: framer's layout projection can't invert a
*live* ancestor rotation, so it leaves a residual tilt that defeats the
counter-rotation trick. Fix: the cards are PLAIN elements (pure CSS orbit —
`forge-orbit-spin` on the ring + `forge-orbit-counter` on each card to stay
upright); the promote/demote reflow runs on the NON-rotating centre layer
instead — on click we measure the card's real screen box
(`getBoundingClientRect`) and a framer element animates x/y/scale from there to
centre. No layout projection through the ring. The idle spin stays a pure CSS
keyframe (GPU, zero React re-renders/frame — feeding rotation through React or
forgeContextBus would reintroduce the documented page-freeze loop).

**Three stacked layers** (fixes "lines over cards" + "lines mixing with identity
text"): z-0 connector lines (rotating) → z-5 identity (static, on a solid
`bg-background` panel so lines behind it never cross its text) → z-10 orbiting
cards (rotating). The two rotating layers share one keyframe so they stay in
phase. z-20 dim backdrop / z-30 expanded card appear only while selected.

**Card visual language** (operator-driven, matches flow-panel accents): white
cards with a coloured 4px LEFT border + a large type icon in a soft accent chip
(Star=primary skills, Sparkles=skills, Compass/Smile/…=role sections,
TrendingUp=strengths, ListChecks=capabilities, Ban=won't-do, BookOpen=knowledge,
Wrench=tools, Radio=channel, Link2=source). The theme model was refactored from
tinted `{shell,header,badge,marker}` to accent `{border,icon,soft}`; `OrbitPanel`
carries `Icon: LucideIcon` (a component rendered at the call site's size/colour).
Titles bumped 9px-uppercase → `text-sm` semibold.

**Spin pauses only on ITEM hover**, not whole-panel hover: `:has(.forge-orbit-chip:hover/:focus-visible)`
+ `[data-frozen]`. Reduced-motion / mobile degrade (static radial / stacked list).

**Stronger list bodies** — capabilities (and won't-do) were a weak bulleted list.
Now `AccentBulletList`: an accent check/X icon per row, and for capabilities a
bold lead + muted detail split on a spaced em/en dash (`/\s+[—–]\s+/`, safe —
compound hyphens have no spaces). This is a presentation fix only; the data is
still flat `capabilities: string[]`.

## Adjacent fix — New-Agent flow (empty chat + first send closes preview)
Both traced to Phase 3 retiring the durable `session_index.kind="forge"` brand.
- **Empty chat:** the invisible bootstrap opener was gated on
  `entry?.kind !== "forge"` (ChatArtifactWorkspace) → always true now → never
  fired. Changed to gate only on `messageCount>0`; forge-ness is established by the
  `forgeGallery` prop + the `forge.session.activate` call just above.
- **Send closes preview:** the first-send navigate in `Index.handleChatStarted`
  dropped `?forge=gallery` → `isForgeBootstrap`→`forgeGallery` flipped true→false
  → the close-edge effect tore down the pane (and the site-context marker). Fix:
  preserve `?forge=gallery` across that one replace. Adversarially verified (5
  lenses): reload-restore/marker/bootstrap-double-fire/normal-previews safe; the
  "mobile canvas re-jump" flag was a FALSE POSITIVE — New Agent navigates straight
  to the final session key, so first-send is a same-key replace and the re-sync
  effect (gated on a sessionKey *change*) never fires.

## Adjacent fix — skills.files preview for per-agent pack skills
Clicking a pack skill (e.g. finn's `growth-core`, installed from the growth-hacker
pack into finn's workspace) threw "skills.files failed". Root cause:
`AgentDetail.tsx` opened the preview modal with `workspaceDir=""`, and in
`resolveSkill` an empty string is falsy → the workspace scan is skipped → the
workspace-local skill isn't found (it isn't a standalone bundled skill) →
`skill not found`. Fix (mirrors `skills.content`): `skills.files` now accepts
`agentId` and resolves the workspace via `resolveAgentWorkspaceDir(agentId)`;
threaded through `listSkillFiles`/`readSkillFile` → `SkillPreviewModal` →
AgentDetail. Explicit `workspaceDir` still wins, so the global Skills page is
unchanged.

## Catalogue search + agent-filter unification
Server bakes a bounded (4KB) lowercased `searchText` haystack (skills,
capabilities, role text, knowledge, body...) into each list summary in
`templateToSummary` — no extra file reads (build time for bundled → baked into
`_gallery-index.json`, runtime for user templates). A no-dep fuzzy ranker
(`forgeFuzzy.ts`) weights name>description>content. The search input moved INTO
the ForgePane header (replacing "Pick an agent") and the operator's search + the
agent's `gallery_filter` now share ONE `ForgeFilter.query` (single source of
truth — an agent-set query shows in the bar and vice-versa); structural narrowing
(templateIds/domains) surfaces as a clearable banner. The input is local+immediate,
the write to the shared filter is debounced, and a ref-latch stops our own
debounced echo from clobbering typing.

## Pending / handoff
- **Structured capabilities** (`{title, description}`): the operator asked for a
  prompt handed to the pack agent. Scope: template-registry type + a
  `normalizeCapabilities` parser (accept string | {title,description}), the 4
  consumers (searchText, forge-templates match, build-gallery-index CATALOGUE,
  the 786-98 re-serializer), re-author 72 pack yamls, regenerate the index. UI
  contract: `TemplateFull.capabilities: Array<{title; description?}>`, rendered as
  bold title + muted description; the UI side (`forgePreviewShared`, ~10 lines) is
  ours to flip when the data lands. Do NOT touch the unrelated runtime routing
  capabilities in `agent-registry.ts`/`types.ts`.
- Orbit redesign is committed but undeployed (operator holding).
