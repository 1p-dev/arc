# Agent Forge v2 — pre-compaction handoff (2026-06-30)

Resume doc for the unified-creation work. Read this first after compaction, then
the plan + the 3 design notes it links. Authoritative plan:
an internal plan.
Design/decisions: [agent creation unification direction](30-agent-creation-unification-direction.md),
[first-meeting/onboarding mechanism](30-agent-first-meeting-onboarding-mechanism.md),
[agent creation shipped record](30-agent-creation-unification-shipped.md).

## Mission

Unify agent creation onto ONE pipeline so no path mints a blank shell, and
converge toward a marketplace of unlimited PEK packs. Journeys: pick / craft /
synthesise / hybrid. Agent-led (tools, no new UI except the existing gallery).

## SHIPPED + DEPLOYED + VERIFIED (live on dev-host)

Commits on origin/main: **`d25a3fbc`** (core), **`1fe42fb2`** (fixes). Engram:
`aea108d4`, `4fbccb1a`.

**The spine (steps 1-5 + ROLE.md guarantee):**
- `plugin/src/forge/agent-spec.ts` — `AgentSpec` (promoted from `ForgeDraft`,
  kept as alias) + `PackSourceHandle` union `{bundled,id}|{synthesised,dir}|{remote,url}|{manual}`.
  `sourceTemplateId` = back-compat sugar for `{bundled,id}`.
- `plugin/src/forge/create-agent-from-spec.ts` — `createAgentFromSpec(spec, ctx)`:
  id-derivation (+`ctx.preferredId`, suffixes on collision), `agent_create` mint,
  `materialisePack`, `applyPackToAgent`, UI nudge. Structured `{ok,...}` outcome.
  NO field validation (each entry point's policy).
- `plugin/src/forge/pack-source.ts` — `materialisePack(handle)` + `specPackSource(spec)`.
- `plugin/src/forge/apply-pack.ts` — 7-step layering seam; GUARANTEES a real ROLE.md.
- `plugin/src/tools/agent-forge.ts` — `agent_forge` LLM tool (PICK pack / CRAFT role);
  registered in `register-agent-tools.ts`, in `TOOLS_PROVISIONING`. Returns
  `chatUrl`/`agentUrl`. `AgentForgeInput` in `tool-schemas.ts`.
- Thin callers: `agent.forge.commit` (validate→delegate), `agent.createFromTemplate`
  (spec-builder, now FULLY layered), `agent_forge`. `create-agent` SKILL Step 2B
  forges via `agent_forge`.
- **End-to-end forge test PASSED on dev-host**: main → agent_forge → fully-layered
  `wanda` (travel-agent pack: ROLE + 8 skills + forceLoaded incl travel-core + tag,
  live in agents.profiles). wanda KEPT on dev-host.

**3 follow-up fixes (`1fe42fb2`):** agent_forge returns chatUrl/agentUrl (+ skill
relays them; new-chat URL is `/chat/<id>`, a SINGLE segment); AgentDetail SkillsTab
fetches `skills.status` with the agent's `agentId` (was global→main); stopped
seeding SOUL/IDENTITY/TOOLS (plugin bootstrap + Player One ensureAgentWorkspace).

## THE SOUL INCIDENT (my bug, fixed by another agent) — lesson

`1fe42fb2` removed the `soulPath`/`toolsPath`/`identityPath` *declarations* in
`runtime/src/agents/workspace.ts` but left ~6 dangling references (return type,
`templatePaths`, early-return, migration `fs.readFile`). Player One's
`node scripts/tsdown-build.mjs` only BUNDLES (no type-check), so it slipped through
→ every agent run crashed `UNAVAILABLE: ReferenceError: soulPath is not defined`
→ site-wide outage. Fixed by another agent (`c49a48bd`, then `a8878277`, `4a308453`).
**LESSONS: (1) grep ALL usages of a var before deleting it. (2) Player One needs a real
`tsc --noEmit`, NOT `tsdown-build`, to catch type errors.** Don't touch workspace.ts
SOUL cleanup further — another agent owns it.

## REMAINING (steps 6-10)

- **6 live-synthesis** — no-match → run `synthesise-peks` (reuse verbatim; web +
  skill-download) → writes pack dir → `materialisePack({synthesised,dir})` →
  applyPackToAgent. + verify gate (scan_skill.py + router-coverage) in materialise.
  **HOLD: other agents are actively in synthesise-peks (`11dfc38d`).**
- **7 welcome-pek onboarding** — IN PROGRESS (investigation done, code NOT started).
  See next section.
- **8 owner-seed USER.md + first-class memory provisioning** in createAgentFromSpec.
  **RE-READ `4a308453` "keep memory mechanics out of PEKs — defer to the platform"
  FIRST — it likely reshapes this step.**
- **9 universal nano-skill memory-tier rule** (NANO_BASELINE) + AGENTS.md guardrail.
  Overlaps with the memory rework too.
- **10 hybrid merge** — deferred (needs collision precedence).

## STEP 7 — investigation findings + plan (resume here)

**Convention (confirmed):** packs ship `welcome-pek.md` at the pack ROOT (not in
`skills/`). Another agent authors these FILES (travel-agent has one — it's
first-meeting INSTRUCTIONS: "read your pre-fill + USER.md, ask only what's missing,
you can help meanwhile, your memory systems handle persistence"). I build the
MECHANISM only.

**Seed reality:** there is NO plugin-callable "start an agent run" server-side.
The proven kickoff is the UI **client-auto-send** (how `onboardingSession.ts` does
main's first run: land on the session → `hiddenKickoffAutoSend` fires a hidden
`[[oc:hidden-kickoff]]` turn → agent opens). So the new agent opens its first
meeting when the operator CLICKS the welcome link (not server-pre-seeded). This is
a deviation from the earlier "server-seeds" decision — flagged to operator.

**Plan (two slices):**
- Part 1 (plugin, low-risk): in `applyPackToAgent`, after the skills install,
  read `path.dirname(packSkillsDir)/welcome-pek.md` (the pack root works for bundled
  AND synthesised since materialise returns `<root>/skills`); if present copy to
  `<workspace>/welcome-pek.md`. Add `welcomeMeeting: boolean` to `ApplyPackResult`;
  thread through `createAgentFromSpec` outcome; `agent_forge` returns
  `welcomeUrl: /chat/<id>/aa/welcome` + mentions it; create-agent skill relays it.
- Part 2 (UI): generalise `onboardingSession.ts` (hardcoded for main) so landing on
  `/chat/<id>/aa/welcome` auto-sends a welcome hidden-kickoff ("read welcome-pek.md +
  USER.md and begin your first meeting"). Verify with real tsc.

`agent_forge` success return is at `plugin/src/tools/agent-forge.ts` (added
chatUrl/agentUrl block). `applyPackToAgent` result interface ~line 30-39, return
at the end.

## CONCURRENCY (shared tree — commits shift under me)

Multiple agents on this tree. Active areas that OVERLAP my remaining steps:
`synthesise-peks` (step 6), PEK memory mechanics `4a308453` (steps 8/9),
welcome-pek FILES (step 7 content), `runtime/.../workspace.ts` SOUL cleanup.
Working tree has others' WIP (identity-avatar.ts, assistant-identity.ts, packs/**).
**Stage ONLY my own paths. Local main may be ahead of origin with others' commits
(e.g. `4a308453` local-only). git fetch + check before pushing.**

## RECIPES (verified this session)

- **Plugin typecheck:** `cd plugin && node ../runtime/node_modules/typescript/bin/tsc
  -p tsconfig.json`. Ignore the 1 pre-existing `acpx-setup.ts` error.
- **Player One typecheck:** use a REAL `tsc --noEmit` (NOT `tsdown-build`, which only
  bundles). UI: `cd ui && node node_modules/.bin/tsc --noEmit`.
- **Deploy to dev-host (remote-build, builds origin/<ref> — PUSH FIRST):**
  `bash .local/scripts/deploy-remote.sh dev-host <plugin|ui|gateway|all> main`
  (needs egress / `dangerouslyDisableSandbox`). Verify symbols:
  `ssh operator@build-host.example.com 'grep -rl <sym> ~/.openclaw/extensions/team-orchestration/dist/'`.
  Do NOT run full `npm run build` locally (regenerates the rollout agent's
  `_gallery-index.json`/`CATALOGUE.md`).
- **Drive main via RPC:** `node debug/openclaw-test/rpc-debug.mjs agent '{"message":..,
  "agentId":"main","sessionKey":"agent:main:aa:..","idempotencyKey":".."}'` (async:
  returns accepted; main runs in background; inspect via ssh / agents.profiles).
- **Agent persistence:** `openclaw.json` inlines ONLY `main`; other agents live in
  `~/.openclaw/agents/<id>/agent.json` (+ profile.json), composed at runtime. Verify
  a forged agent via `agents.profiles`, NOT a grep of openclaw.json.
- **LF:** normalise touched files (`sed -i '' 's/\r$//' <f>`) before commit.
- **Git:** stay on `main`; stage only my paths; commit msgs end
  `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`.

## OPEN / PENDING

- Operator offered-but-unanswered: add 3 process learnings to dev-skills
  (typecheck recipe, don't-run-full-build, Workflow trailing-comma gotcha)? (ask-first.)
- Verify Fix B live: hard-reload wanda's Skills tab on dev-host — should now show the 8
  travel skills.
- Ultracode currently OFF (was ON earlier). Don't auto-run Workflows unless opted in.
