# Agent-creation unification — agreed direction + resolved forks (2026-06-30)

**Status:** direction agreed with operator  after a design pass.
Extends the Agent Forge v2 plan (an internal plan).
Companion: [the first-meeting/onboarding note](30-agent-first-meeting-onboarding-mechanism.md).

## The chosen spine — "One Door over a PackSource seam"

Unify the 3 (really 4) creation paths onto ONE pipeline. ~70% already shipped
(`applyPackToAgent`). Remaining work is an extract-function refactor + one
synthesis dispatch shim, not a rewrite.

| Piece | What | Status |
|---|---|---|
| **`AgentSpec`** | one spec every journey produces; promote the exported `ForgeDraft` ([apply-pack.ts](../../../../plugin/src/forge/apply-pack.ts):10-29). Its `source` becomes a tagged union `{bundled,id} \| {synthesised,dir} \| {remote,url} \| {manual}` (replacing the bare `sourceTemplateId`, kept as back-compat sugar). | promote existing |
| **`createAgentFromSpec(spec, ctx)`** | THE orchestrator; extract the ~130 lines still inline in `agent.forge.commit` (agent-management.ts ~479-587). Only place id-derivation + base mint + pack-resolve + layering coexist. New file `plugin/src/forge/create-agent-from-spec.ts`. | extract-function |
| **`applyPackToAgent`** | the unbypassable 7-step layering seam. | shipped |
| **`PackSource.materialise(handle)`** | marketplace narrow-waist: returns a local `skills/` dir or undefined. Bundled / synthesised / remote all satisfy one method; orchestrator never learns which fired. Bundled impl wraps `bundledTemplatesDir()`. | new, ~1 method |

The 3 paths collapse to thin callers: `agent.forge.commit` -> ~15-line wrapper;
`agent.createFromTemplate` -> 5-line spec-builder (delete its bespoke ROLE
overwrite); raw `agent_create` stays the inner primitive + a new thin
`agent_forge(spec)` LLM tool for the conversational door. The `job-worker`
fallback (agent-create.ts:253) refused for non-sandbox workers with no
resolvable pack.

**Journeys:** pick / craft / synthesise / hybrid all produce an `AgentSpec`.
**Load-bearing caveat:** craft only installs body-less skill *names*; it is only
safe for slugs that resolve globally (`plugin/skills/`, e.g. `job-worker*`).
Anything needing a real body routes to **synthesise** (else blank shell relocated,
not killed). Hybrid (merge two pack dirs) deferred — seed-once collision picks a
silent winner; needs deliberate precedence first.

## Resolved forks (operator decisions, 2026-06-30)

1. **Synthesis is INTERACTIVE, not a detached job.** Operator participates in the
   session while `synthesise-peks` runs its interview (it is already an interactive
   interview). No background-job + progress-surface infra needed. Simpler.
2. **Remote DEFERRED — but synthesis KEEPS its web + skill-download grab.** Two
   different "remotes"; do not conflate (operator clarified 2026-06-30):
   - **KEEP (already shipped):** `synthesise-peks` reaches the web
     (WebSearch/WebFetch) and downloads/distils existing market skills
     (skill-marketplace) as raw material when it generates a pack. This is how the
     67 rollout PEKs were built and is what makes "unlimited via generate" real.
     The create-flow live-synthesis **re-uses this exact skill** — the same one used
     to make all the rollout packs — NOT a new/parallel synthesizer.
   - **DEFER:** a separate **remote marketplace of pre-built packs**
     (`RemotePackSource`: fetch whole finished packs from a remote catalogue, with
     auth/TTL/entitlement). The `source` union leaves the seam; build later.
   So "unlimited" is delivered today by synthesis; only the remote pre-built-pack
   marketplace is deferred.
3. **No pack tool auto-provisioning yet.** Packs *can* declare tool defs in the
   draft; the create flow returns them as `pendingTools` (nothing auto-installs —
   a human `tool-author` walk). For now packs ship **no tools**; add tool support
   later.
4. **Always verify synthesised packs, explain in PLAIN language.** The automated
   gate always runs (security scan `scan_skill.py` + router-coverage check + a
   trigger-test) inside `materialise` before bytes land. Surface the result to the
   operator in simple language ("I checked the new skills — all good" / "found one
   issue: ..."), not a technical dump. Not necessarily a blocking human `verified`
   step, but verification is never skipped.

## Migration order (lowest-risk first)

1. Promote `ForgeDraft` -> `AgentSpec`, delete inline restatement (agent-management.ts:436-455), add `source` union + back-compat shim. Zero behavior change.
2. Extract `createAgentFromSpec` verbatim from forge.commit. Diff-verify by forging a known pack before/after.
3. Add `PackSource.materialise` + `BundledPackSource`.
4. Rebuild `agent.createFromTemplate` as a spec-builder over the orchestrator.
5. Register `agent_forge(spec)` tool; redirect create-agent Step 2B; then refuse the job-worker fallback for pack-less non-sandbox workers.
6. Wire `synthesisePackToDir` dispatch shim (interactive) + the verify gate inside `materialise`.
7. Hybrid merge last (after collision precedence is designed).

Signposting (separate, docs-only, ships independently): a build-method table in
`create-agent` (PICK / CRAFT / SYNTHESISE / HYBRID), orthogonal to audience
(sandbox/worker/coordinator). See [Agent Forge](../../../concepts/projects/agent-forge.md).

## Agent-led, tool-driven, no new UI (operator, 2026-06-30)

The whole flow is AGENT-LED: main orchestrates by calling TOOLS — no new UI panels.

**The one UI that helps (and stays):** the existing **searchable Forge catalogue
wide-preview** (the gallery). It is a thin front door onto the same `agent.forge.commit`
RPC; everything still works purely conversationally without it. We do NOT extend the UI
for synthesis / welcome-pek / memory / owner-seed.

**Out of scope here — STUB only:** when the catalogue becomes unlimited / marketplace-backed,
that searchable gallery will need updating to search an UNBOUNDED set — a SEPARATE task,
NOT in this plan. Leave a stub/seam so we are ready: the future `forge.catalogue.search(intent)`
RPC returning a shortlist the LLM ranks (preserves LLM-matches-not-classifier on a bounded
page, instead of reading the whole 1446-line CATALOGUE.md). Stub it; do NOT build it here.

**Selection relay — ALREADY EXISTS, rely on it as-is (operator, 2026-06-30):** the gallery
becomes a pure SELECTION surface — no commit/forge/build buttons, no preview/building modes
(that simplification is part of the separate UI task, not this plan). The mechanism that
silently tells the agent which PEK the user is viewing is already shipped: the UI publishes
the selected template into the agent's prompt SIDEKICK (commit `d4f4333` "always publish
selected template to rider context"; `forge.session.state` -> `before_prompt_build` forge
directive, agent-management.ts:348). So when the user selects a PEK and then speaks, the
agent already knows which one is being viewed and acts (calls `agent_forge`). This plan
RELIES on that relay and builds NOTHING new for it; retiring the commit button + extra modes
is the separate UI task's job.

Split that keeps "always-forge" intact:
- **Agent decides + invokes** (LLM judgment): choose pack/journey, gather requirements,
  distill owner facts, write the welcome-pek pre-fill, trigger the build.
- **Server guarantees the mechanics** (deterministic, can't be skipped, runs INSIDE the
  tool call): layering (`applyPackToAgent`), `PackSource.materialise`, memory-system
  provisioning, `USER.md` owner-seed, the `:aa:` first-meeting seed. This is why the
  irreducible setup lives in `createAgentFromSpec`, NOT as loose steps the agent hand-
  assembles — so no path yields a blank/half-built shell.

Tools the agent uses: **`agent_forge(spec)`** (create + layer + provision; the
conversational entry — `agent.forge.commit` stays as the UI's entry to the same code),
**`synthesise-peks`** (skill, synthesise journey), and existing workspace/chat/memory
tools for the welcome-pek pre-fill + first-meeting seed.

## Memory systems must be FIRST-CLASS in createAgentFromSpec (operator, 2026-06-30)

Every forged agent must come out with a properly-configured, agent-owned **memory
system** — not left to a manual main step.

- **Partly exists, NOT first-class yet.** Memory Systems v2 (shipped 2026-06-29,
  an internal plan) puts each agent's memory under `<workspace>/memory/`
  with per-agent search-context (the `s` flag), self-serve subscription, a
  memory-router skill, and a write contract/style skill. Fresh install provisions
  defaults (main/coordinator/general). BUT for a FORGED agent, memory-system
  creation is today a CONVERSATIONAL step in `create-agent` SKILL.md ("memory setup")
  + Fold auto-attach in `agent_create` — i.e. it depends on main remembering to do
  it, not on the forge code.
- **Requirement:** `createAgentFromSpec` provisions + registers the agent's memory
  system automatically (under `<workspace>/memory/`, wired to its `context_search`
  search-context, with the right write contract), so the agent can save + recall
  from turn one.
- **Prerequisite for welcome-pek persistence:** the onboarding agent can only "save
  what it learned to its memory system" if it HAS one configured. So this gates
  [first-meeting/onboarding note](30-agent-first-meeting-onboarding-mechanism.md). The owner-facts `USER.md` seed is the
  always-on slice; the memory system is the recall-on-relevance slice.
