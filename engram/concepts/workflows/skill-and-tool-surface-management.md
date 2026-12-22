---
created: 2026-06-01
updated: 2026-08-01
---
# Skill And Tool Surface Management

Skills, tools, and catalogues need explicit surface management because hidden registration does not make them usable.

## Rules

- A public agent tool must be in a toolset or always-on group.
- New agent tools use clear, unprefixed names by default. The historical `oc_` prefix is a compatibility artefact, not a namespace requirement. Use a prefix only for a real collision, an external compatibility contract, or a deliberately separate namespace. Keep existing names unless there is a reason to migrate them.
- The capability verb in `query2` helps context search surface the skill an agent actually needs.
- Tool result reminders are appropriate when a recurring drift happens immediately after a specific tool call.
- Skills cannot link unreachable source; public skill text must not depend on private files or local-only paths.
- Build and prune skill indexes safely: prune generated/indexed surfaces only when the source of truth is clear.
- Custom skills migration should preserve user-owned skill content and avoid silently overwriting local edits.
- Warm boot should avoid unnecessary skills churn; repeated rebuilds should be profiled and cut.
- Router skills own detailed tool contracts; nano skill entries should stay as
  terse trigger-to-action pointers.
- Moving a skill between universal and child surfaces needs both the directory
  move and stale-source retirement. Frontmatter alone does not change index
  kind or source precedence.
- Renaming a bundled skill is a rename **plus a retire**, not just an edit:
  `git mv` the dir and change the `name:` frontmatter, update every force-load /
  hint list and shipped skill that names it, AND add the OLD name to the
  retired-prune lists -- `RETIRED_UNIVERSAL` / `RETIRED_ROLE` in
  `plugin/scripts/build-skills-index.mjs` (authoritative, emitted into
  `skills-index.json`) and the `RETIRED_UNIVERSAL_SKILLS` /
  `RETIRED_ROLE_SKILLS` fallback constants in `runtime/src/agents/skills/sync.ts`. Skip
  the retire step and deployed tenants keep the stale `~/.openclaw/skills/<old>`
  dir forever -- the boot prune is a narrow list-based delete of exact names,
  never a blanket sweep, because that dir also holds Forge packs and
  operator-authored skills. Leave engram/planning mentions of the old name
  untouched: those are dated records, not live refs (agent-core still sits in
  them after its own retirement).
- Skill/tool/toolset renames must also sweep executed update notes and prompt
  config force-load pins. `ops/updates/**/*.md` is not passive documentation: the
  main-update walkthrough executes those names, so a stale toolset can strand
  every tenant behind that version. Per-agent `prompt-config.json`
  `skills.forceLoaded` pins also persist until an explicit deprecated-name
  strip layer removes them.
- Repo-root `AGENTS.md` should stay a lean router. Platform mechanism detail
  belongs in dev-skills, planning, or engram concepts loaded on demand, because
  every paragraph in AGENTS.md is base-prompt material for every dev session.
- The `nano-` prefix is a visibility flag, not just a name. `isNanoSkill`
  (`name.startsWith("nano-")`) hides a skill from the operator-facing skill
  lists (global catalogue + per-agent list) while it stays force-loaded and
  still shows in the Prompt Inspector, and force-loaded `nano-*` skills render
  first as plain base-prompt text. Prefix a force-loaded system-baseline skill
  with `nano-`; keep operator-installable skills unprefixed.
- Model/provider help routes through the `models-providers` router: it owns the
  `models` tool contract and delegates to who-am-I, healing, config, and usage
  skills. Runtime surface and recovery are deliberately separate skills:
  `models-providers` (universal) covers listing, checking and switching;
  `heal-models-providers` (child, reached from `heal`) covers stale catalogues,
  cache flush, credentials, quotas and outages.
- Skills must not teach tools that are outside the toolset they ask agents to
  load. If `workspace-use` agents need `workspace_list`, either include it in
  that toolset or stop instructing those agents to call it.
- `tools_load` and continuation adverts should reflect the per-agent
  dispatchable surface, not just the global plugin registry. "Loaded but not
  callable" creates unknown-tool loops and transcript repair hazards.
- Skill changes ship via plugin deploy, not gateway deploy. The build
  regenerates `skills-index.json` with per-skill md5 values. **Superseded
  2026-06-18** (commit `9f1d105b5`, re-confirmed 2026-07-24): the generated
  index is no longer tracked. `.gitignore` line 64 ignores
  `plugin/skills-index.json`, so there are no md5 bumps left to commit. The
  tracked sources of truth for a release build are
  `plugin/scripts/build-skills-index.mjs`, the skill files themselves, and the
  runtime fallback constants in `runtime/src/agents/skills/sync.ts`. Regenerate the
  index locally to verify a change; do not stage it.
- Only top-level router skills belong in `plugin/skills/`; children live in
  `plugin/skill-data/` and are reached via routers.
- Removing a skill from search is a **directory move, not a frontmatter flag**.
  `disable-model-invocation: true` only suppresses the Player One harness's native
  `<available_skills>` prompt injection; it does nothing to Player One's own
  `skills_search`. Universal skills under `plugin/skills` enter the search
  index; skills under `plugin/skill-data` are emitted as `kind: child`, get the
  internal `parent: "_child"` marker in `discoverFromIndex`, and `buildSearchIndex`
  skips anything carrying a `parent` (`if (skill.parent) continue`, plus the
  `skill-catalogue*` exclusion) in `runtime/src/agents/skills/sync.ts`. A child stays
  loadable by exact name; it just stops being findable. To hide a detailed skill
  behind a router you must physically move it to `skill-data`.
- Demoting a universal skill to a child is a rename **plus a retire**, exactly
  like a rename. The old top-level name has to enter `RETIRED_UNIVERSAL`
  (`plugin/scripts/build-skills-index.mjs`) and `RETIRED_UNIVERSAL_SKILLS`
  (`runtime/src/agents/skills/sync.ts`), or installed tenants keep the stale searchable
  `~/.openclaw/skills/<old>` copy forever and it keeps outranking the new child.
  `troubleshooting -> heal-troubleshooting` is the worked example.
- `pruneStaleSkills` has a health gate before it deletes anything: if the loaded
  index reports fewer than 50 universal or fewer than 20 child skills it logs
  `prune skipped -- index looks unhealthy` and returns. A truncated or
  half-built index therefore cannot mass-delete installed skills, but it also
  means a retirement silently does not land if the index is malformed.
- One searchable entry per problem domain. Platform diagnosis and recovery has
  exactly one: `heal`. Rival public entries for the same domain split search and
  send agents down the shallower path.
- A consolidation router stays short and first-principles: the specialist areas,
  the goal, and only the few ordering constraints that prevent damage. Detailed
  procedure belongs in the children. Anything the map does not cover routes to
  `bug-report` with the evidence preserved rather than being handled inline.
- A general first-response playbook is a child, not a second public router.
  `heal-troubleshooting` classifies vague symptoms, rules out browser/cache/network
  causes, reads common provider failures, carries the safe missing-chat index
  repair, enforces the config-change approval gate, and escalates. It must not
  grow its own area map competing with `heal`.
- Regenerate `skills-index.json` **after** LF normalisation, not before, or the
  recorded md5 values will not match the final on-disk bytes. Plain `sed` is not
  on this PowerShell path; use the `sed` bundled with Git for Windows.
- Deleting a `SKILL.md` leaves an empty directory behind. It cannot enter the
  index without a manifest, so nothing fails loudly, but it survives on disk
  until a layout audit catches it. Resolve the absolute path and confirm the
  directory is empty before removing it.
- Fold semantic search still returns the pre-move path until the move is
  indexed. After the mandatory Fold search, read the working-tree child directly
  rather than trusting the returned source path.
- `git diff` does not show an untracked moved-to file until it is staged, so
  scoped status checks during a skill move must include untracked files or the
  new child is silently omitted from the commit. For the same reason, exact
  path-set verification of a staged skill move needs
  `git diff --cached --name-only --no-renames`: rename detection collapses the
  old and new paths into a single destination and hides one of them.
- The acceptance check for a skill-surface change is static assertions against
  the regenerated index, not a read of the source tree: the intended router is
  the only universal entry for its domain, the moved skill is `kind: child`, the
  old name is absent from `skills` and present in `retired`, every route named
  in the router map resolves to a real skill, and the actual file md5 values
  match the generated ones. Pair it with a repo-wide grep proving no live skill
  still references the retired name, `node --check` on the build script, and
  `npm --prefix tests run test:unit -- skills-sync-config-mutations`.
- Site Assist behaviour belongs in `ui-assistant`, not `channel-webchat`.
- Fold skills use the `fold-api` router plus children; Player One-specific gateway
  RPC and workspace attachment knowledge lives in the `fold-tools` child.
- Host file/shell tools that should be progressively loadable must appear in
  `allow`/`alsoAllow`, not only in a Player One profile. The plugin
  `tools_load` allowlist does not expand profiles.
- Customer/public agents stay on exclusive allowlists. Making coding tools
  loadable for active internal roles must not leak them to support or
  passthrough surfaces.
- If a progressive-disclosure tool is advertised, the gateway should instantiate
  it. Prefer always-attached tools that return a normal unconfigured result over
  factory `null`, or the model can load a tool that dispatch cannot call.
- Instance-facing skills must describe tools/RPCs/files that exist on the
  instance. Do not reference development source paths or code symbols in a skill
  read by an agent running on a deployed instance.
- `before_message_write` hooks are synchronous; runtime classifiers that run
  there need sync data access or precomputed per-run state.
- Tool availability has two layers: a role ceiling and the runtime dispatchable
  set. A static allowlist cannot express owner/model/sandbox gates; do not treat
  them as identical.
- Owner-only is one of those runtime gates. A non-owner subagent can have a tool
  in its allowlist or persisted `loadedTools` and still be unable to dispatch it
  because Player One strips owner-only tools when `senderIsOwner` is false.
  Agent-facing loaders and classifiers must surface `owner_only` as a terminal
  policy result, not tell the model to load the tool again.
- `profile: "full"` means no core-tool profile clamp, not unlimited plugin tool
  access. Plugin tools still require explicit `allow`/`alsoAllow`, so do not map
  full profile to "all plugin tools".
- Coordinator-only job tools belong in a dedicated allowlist group and should
  be pinned by tests. Main spawns coordinators; coordinators spawn workers and
  request input.
- When two always-loaded nano skills touch the same surface, keep the substance
  in one place and leave pointers elsewhere. The sub-agent surface is owned by
  the `delegate` skill; `nano-loop` carries the short Spawn pointer and
  `nano-misc` points back rather than repeating tool contracts.
- Before `oc_sessions_spawn`, agents should search for an existing specialist
  agent and spawn that profile when it owns the work. Generic self-clones are
  the fallback, not the first choice.
- Instance-facing `ui-*` Site Assist skills should name tools, toolsets, and
  skills directly, but should not teach loading syntax or expose source paths,
  RPC names, React symbols, or unreachable file links.
- Agent-facing skill content should refer to other skills by skill name, not by filesystem path. Paths are layout-specific and bypass attached notes when the agent reads files directly. Maintainer-only sections may mention repo paths when clearly labelled for developers.
- Do not teach mechanics the model already owns. Preserve the non-obvious convention and its reason, not routine invocation syntax.
- Skill pruning depends on directory ownership. Mixed universal skill dirs must use targeted retired-name and child-shadow cleanup. Plugin-exclusive child dirs can be full-set pruned against the index. Role dirs use explicit retired role lists for conservative cleanup.
- Base-prompt reachability is force-loads plus capped role hints. `tier: core` does not make a skill prompt-visible by itself. Keep always-on router maps tiny and push domain detail into load-on-demand routers.
- Worker hint budgets are a curated surface, not a dumping ground. Keep only
  genuinely-additive craft skills; drop hints whose capability a worker already
  reaches via its force-loaded router/pointer layer (`nano-common-router`,
  `nano-platform-reference`, `nano-skill-loading`) or an always-on tool
  (`context_search`). Defaults live in `ROLE_HINT_DEFAULTS` / `WORKER_COMMON`
  (`runtime/src/agents/prompt-config/config.ts`); the forge **bakes** the resolved list into each
  agent's `prompt-config.json` at create time (`buildForgedSkillsConfig` ->
  `apply-pack.ts`), so trimming the code defaults only reaches NEW agents plus the
  empty-hinted base agents. To retire a default worker hint across the EXISTING
  fleet, add it to `DEPRECATED_HINTED_SKILLS` and let the boot strip
  `stripDeprecatedHintedFromConfig` (`agent-provision.ts`) clean it — the hint-tier
  analogue of the force-loaded `DEPRECATED_FORCE_LOADED_SKILLS` prune. It runs
  on-disk only (there is deliberately NO runtime filter in
  `getEffectiveSkillsConfig`, so `main`/`coordinator` keep their dynamically-resolved
  `COMMON_HINTS`), removes only the named entries so genuine per-pack hints survive,
  and skips the reserved router/orchestrator roles identified by role — `main` by
  `default`, `coordinator` by the `messaging` tools profile, plus
  `flowdown-compiler`/`passthrough` — never by literal id alone.
- `$HOME/.openclaw/workspaces` is the authoritative workspace tree across supported layouts. Agent workspaces are workspaces with `prompt-config.json`; do not use state-dir decoys or source-tree assumptions to classify them.
- `skills-index.json` is the authoritative bundled skill set. A global skills directory can contain bundled, migrated, Forge, and user-owned content, so migrations must not infer bundle membership from files merely being present there.
- Force-loaded custom skill bodies must resolve from `custom-skills` and workspace skill directories as well as global and role dirs. Safe migrations that move forge packs must not silently remove their prompt bodies.
- New Forge pack skills install to the forged agent's own workspace. Shared
  global pack skills remain only for existing tenants/fallback, and UI preview
  RPCs may lag behind runtime resolution if they are not workspace-aware.
- Do not force-load generic persona/Core pack skills. If a pack skill only
  re-teaches role identity that is already in `ROLE.md`, remove it or demote it
  to hinted only when it contains a concrete non-obvious nugget.
- Adding a new agent-visible gateway tool is multi-layer: factory, optional
  unprefixed keep-name, curated tool catalogue/profile gate, plugin role
  allowlist, existing-install tool-config migration, and skill guidance. A tool
  in the full UI catalogue can still be absent from a specific agent. Diagnose
  effective availability with the agent tools-get surface, not only the full
  catalogue.
- Runtime-only child skills belong in `plugin/skill-data` when they should be
  loadable by name but not broadly searchable as universal skills. Shipping a
  new child skill requires the generated `skills-index.json` and HOME sync, not
  just copying the source folder.
- Document/PDF routing uses three verbs: read a binary into markdown via
  document-understanding skills, edit an existing PDF via PDF-edit skills, and
  generate a new PDF/DOCX/EPUB from markdown or HTML via the document generator.
  Leaf skill descriptions should lead with their verb and explicitly defer
  neighbouring verbs to avoid search collisions.
- The strategic direction for loadable tools is one Player One-owned visibility
  authority covering load, advertise, and dispatch. The owner-only NAME
  question already has that one owner (`runtime/src/agents/tools/policy/owner-only.ts`);
  loaders and classifiers read it, none mirrors it.

## Heal router surface

Current shape as of 2026-07-24, verified against the tree. `plugin/skills/heal/SKILL.md`
is the single universal entry (`tier: core`); every specialist is a child or an
existing domain owner. The area map routes: `heal-troubleshooting` (first
response -- UI, login, connection, missing feature, gateway or service),
`heal-scan-evidence` (unclear fault, evidence gathering), `heal-diskspace`,
`resource-guard` (memory pressure and OOM risk), `heal-chat-history` (chat
identity, transcript generations, sidebar, Trash semantics), `heal-chat-recovery`
(lost chat, orphaned row, archive recovery), `active-runs` (stuck reply, gateway
restart), `heal-models-providers`, `heal-vault-migration`, `heal-hosting`,
`job-debugger`, `heal-projects`, `heal-engram`, `fold-api`, `flow-router` and
`node-connect`. The router keeps only three cross-cutting rules: an active disk
safeguard is loaded before anything is inspected, otherwise gather read-only
evidence in the closest specialist before changing state, and fix and verify one
fault at a time.

The 2026-07-16 consolidation shipped 13 routes; the map has since grown to 16 as
`heal-chat-recovery`, `heal-vault-migration`, `heal-projects` and `heal-engram`
were added and memory pressure was split out to `resource-guard`. That growth is
the expected pattern: new rows in the map, detail in new children, router prose
unchanged. Bundled totals moved the same way -- 344 skills (181 universal, 154
child, 9 role) at consolidation, 368 (174 universal, 185 child, 9 role) on
2026-07-24. Universal count falling while children rise is the consolidation
working.

Note that `healthcheck` is an unrelated universal skill (host security
hardening), not part of this family.

## Related

- [[tool-rule-placement]]
- [[agent-entrypoints-and-hooks]]
- [[git-concurrency-and-scoped-commits]]
- [[skills-runtime-injection]]
- an internal note
- an internal note

## History

- 2026-06-01: Created for skill/tool surface management.
- 2026-06-12: Added router/child skill layout, plugin-shipped skills, Site Assist, and Fold skill routing.
- 2026-06-16: Added loadable coding-tool allowlist rules, advertised-vs-instantiated
  tool factory guard, and instance-skill source-path boundary.
- 2026-06-19: Added ceiling-vs-dispatchable rules, `profile: full` plugin-tool
  boundary, and coordinator-only tool grouping guidance.
- 2026-06-20: Added nano de-duplication, delegate ownership, specialist-before-spawn,
  and Site Assist authoring-surface guidance.
- 2026-06-23: Added skill-name references, model-native mechanics pruning, directory-owned prune strategy, and base-prompt reachability rules.
- 2026-06-23: Added workspace/skill path authority, bundled-index authority, and custom/workspace force-load resolution rules.
- 2026-06-25: Added multi-layer agent-tool registration, child skill-data
  deployment, and document/PDF routing rules.
- 2026-06-29: Added Forge workspace-local pack skill rules and the
  force-loaded persona purge rule.
- 2026-07-01: Added the owner-only load/dispatch divergence lesson and the
  Player One-owned visibility-authority direction.
- 2026-07-01: Added the bundled-skill rename+retire procedure (retired-prune
  lists in both build-skills-index.mjs and skills-sync.ts) and the `nano-`
  prefix visibility-flag rule.
- 2026-07-07: Added update-note/force-load-pin rename sweep and AGENTS.md
  router-brevity rule.
- 2026-07-19: Made clear unprefixed names the default for new agent tools while retaining existing prefixed compatibility contracts.
- 2026-07-24: Folded in the 2026-07-16 heal router consolidation -- one
  searchable entry per problem domain, the search-surface move rule
  (`disable-model-invocation` does not de-list from `skills_search`), the
  demote-to-child retire step, the `pruneStaleSkills` health gate, skill-move
  authoring and verification gotchas, and the current heal router surface.
  Corrected the `skills-index.json` rule: the generated index has been
  gitignored and untracked since 2026-06-18, so there are no md5 bumps to
  commit.

## Current discovery and mutation safeguards

Exact-tool loading is the default when a caller supplies one tool name; the singular key is `tool`, while batched loading uses `tools`. Successful progressive loading carries `addedToolNames` through the tool result so Pi can defer the new schema without rewriting the cached prefix. Tool adapters preserve argument preparation and execution metadata, and every provider-facing schema passes through the central normaliser.

Role defaults are a safety kernel, not replaceable user data. A production `tools_manage force` call proved that a tiny explicit list could remove `tools_search`, `tools_load`, `skills_search`, `skills_load`, `context_search` and `save_memory` even while the outer full policy remained healthy. Force and hint mutations must be additive or explicitly replacement-labelled, and the effective force set must preserve the role discovery kernel. Resetting both arrays to empty restores role defaults without a restart after the prompt-config cache expires.

Ordinary memory saves use the direct authorised route. Loaded skills expose a `Saving changes:` line derived from their source and current writer authority; a permitted body edit reviews attached notes and folds in relevant guidance, while a notes-only or unknown route calls `save_memory` directly. `nano-saving-memory` is force-loaded for trusted working roles but excluded from sandbox, Engram and passthrough. Skill-note writes reveal the current text after saving and support a simple full-text bulk replacement with an explicit truncation guard.

The force-loaded router carries the small execution-shape classifier. Focused one-off coding goes directly to `coding-router`; `work-router` loads only for job-, flow-, process- or task-shaped work, repeatability, recurrence, state, ordering, approval, background execution or multi-agent coordination. Trusted workers may create caller-side jobs, work on skills and use assigned credentials; only platform-wide administration remains redirected.

Failure-learning wrappers treat explicit structured failures as authoritative, limit shell-text inference to command-producing tools and suppress ordinary transient network failures. Content containing phrases such as `permission denied` must not be wrapped as a failed tool call. Full changes are in an internal note.
