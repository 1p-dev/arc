# Agent-creation unification — SHIPPED + deployed (2026-06-30)

The structural core of the unified-creation build landed and is **live on dev-host**.
Commit `d25a3fbc` (pushed to origin/main), deployed via
`bash .local/scripts/deploy-remote.sh dev-host plugin main`, verified: the symbols
`createAgentFromSpec` / `agent_forge` / `materialisePack` are in the deployed
bundle and the gateway is active.

Design + rationale: [agent creation unification direction](30-agent-creation-unification-direction.md) and
[first-meeting/onboarding mechanism](30-agent-first-meeting-onboarding-mechanism.md). Executable plan + step order:
an internal plan.

## What shipped (steps 1-5 + the ROLE.md guarantee)

All 3 creation paths now funnel through ONE orchestrator + ONE layering seam, so
no path can mint a blank shell ("always-forge", agent-forge-v2 §4):

```
agent.forge.commit ──┐
agent.createFromTemplate ──┤─> createAgentFromSpec ─> materialisePack ─> applyPackToAgent
agent_forge (LLM tool) ──┘     (id, mint, UI nudge)   (PackSource)       (ROLE, skills, config, tags, avatar)
```

New files under `plugin/src/forge/`:
- `agent-spec.ts` — `AgentSpec` (promoted from `ForgeDraft`, kept as deprecated
  alias) + `PackSourceHandle` union `{bundled,id}|{synthesised,dir}|{remote,url}|{manual}`;
  `sourceTemplateId` is back-compat sugar for `{bundled,id}`.
- `create-agent-from-spec.ts` — `createAgentFromSpec(spec, ctx)`: id derivation
  (+ `ctx.preferredId`, suffixes on collision), `agent_create` mint, materialise,
  `applyPackToAgent`, UI nudge. Returns a structured `{ok,...}` outcome. Does NO
  field validation (each entry point owns its policy).
- `pack-source.ts` — `materialisePack(handle)` + `specPackSource(spec)`: the
  provider seam. Bundled wraps `bundledTemplatesDir()`; synthesised = `<dir>/skills`;
  remote logs + returns undefined (deferred); manual = undefined.
- `apply-pack.ts` — the 7-step layering seam (extracted earlier this session).
  Now also GUARANTEES a real `ROLE.md`: identity + body, or a `# Role` from the
  spec's description/domain when no body ships. This replaces the deferred
  blank-shell guard.
- `plugin/src/tools/agent-forge.ts` — the `agent_forge` LLM tool (PICK a `pack` /
  CRAFT a `roleBody`+`skills`). Registered in `register-agent-tools.ts`, added to
  `TOOLS_PROVISIONING`. `AgentForgeInput` schema in `tool-schemas.ts`.

Thin callers / prompt:
- `agent.forge.commit` shrank to validate (forge-draft completeness gate) →
  `createAgentFromSpec` → respond.
- `agent.createFromTemplate` rebuilt as a spec-builder over the orchestrator —
  now FULLY layered (was ROLE-only); honours its explicit id via `preferredId`.
- `create-agent` SKILL.md Step 2B rewritten: forge workers via `agent_forge`,
  never raw `agent_create`.
- `CreateAgentModal.tsx` — dropped the now-unreachable "already exists" branch.

## Behavior changes to flag (verify on next live test)

- `createFromTemplate` agents are now fully-layered (pack skills installed +
  force-loaded, prompt-config, tags, avatar) and get the first-person identity
  header in ROLE.md.
- ID collisions SUFFIX (`devops-2`) instead of erroring "already exists" — for
  forge.commit, createFromTemplate, and agent_forge alike.
- The modal's "Gateway restart required" toast is now inaccurate (forged agents
  are live immediately) — UI copy, left for the separate UI task.

## NOT yet done (remaining steps)

- Step 6: wire `synthesisePackToDir` (live synthesis, reuse `synthesise-peks`
  verbatim) + the verify gate (`scan_skill.py` + router-coverage + trigger-test,
  plain-language report) inside `materialisePack`.
- Step 7: welcome-pek onboarding (the `welcome-pek.md` file + create-flow detect/
  install + server-seed `:aa:` first turn + pre-fill + "meet your new agent…" link).
- Step 8: owner-seed `USER.md` + first-class memory-system provisioning in
  `createAgentFromSpec`.
- Step 9: the universal nano-skill memory-tier rule (NANO_BASELINE) + AGENTS.md
  guardrail (promote sparingly, trim on write).
- Step 10: hybrid merge (after collision precedence is designed).
- Deferred/out-of-scope: remote pack marketplace, pack tool auto-install, the
  catalogue-search UI update (stub only).
- **Runtime end-to-end test: PASSED (2026-06-30, dev-host).** Drove `main` via the
  paired-device `agent` RPC ("forge a travel-agent worker named Wanda"). main
  loaded create-agent + the forge tool and called **`agent_forge`** (NOT raw
  `agent_create`) -> createAgentFromSpec -> applyPackToAgent. Result on disk +
  runtime: real ROLE.md (identity + the pack's `# Role`/`# Principles`/`# Character`);
  all 8 travel skills installed in `<workspace>/skills/` (`[forge.commit] installed
  8 pack skill(s) for wanda`); prompt-config `skills.forceLoaded` = nano baseline +
  `agent-security` + **`travel-core`**; tag "Specialist"; `agents.profiles` shows
  her as a live `worker`, domain `travel`. No blank shell. The conversational path
  is proven end-to-end on a real deploy.

## Process learnings (this session)

- **Typecheck the plugin** (no typecheck script; build is esbuild, no type
  checking): `cd plugin && node ../runtime/node_modules/typescript/bin/tsc -p
  tsconfig.json`. One PRE-EXISTING error in `src/tools/acpx-setup.ts`
  (`ConfigDiff.changed` → `changes`) is unrelated noise; filter it out.
- **Plugin deploy to dev-host** (remote-build, builds origin/<ref> — push first):
  `bash .local/scripts/deploy-remote.sh dev-host plugin main` (needs egress /
  `dangerouslyDisableSandbox`). Verify symbols landed:
  `ssh operator@build-host.example.com 'grep -rl <symbol> ~/.openclaw/extensions/team-orchestration/dist/'`.
  Do NOT run the full `npm run build` locally — it regenerates `_gallery-index.json`
  / `CATALOGUE.md` (the rollout agent's domain); use `node scripts/build.mjs` alone
  to just verify the esbuild bundle.
- **Workflow-tool script gotcha**: the Workflow parser rejects trailing commas in
  function-CALL argument lists (e.g. `agent("...", {opts},)`) and some unicode
  (`§`, em-dash) — even though `node --check` accepts them. Keep agent() calls
  single-line with no trailing comma; ASCII only.
- **Agent persistence gotcha (don't grep openclaw.json for a forged agent).** On
  dev-host (and tenants), `openclaw.json` inlines ONLY `main`; other agents live as
  `~/.openclaw/agents/<id>/agent.json` + `profile.json` and are merged into the
  runtime config by `composeAgentsIntoConfig`. So `grep wanda openclaw.json` = 0 is
  EXPECTED, not a missing-agent bug — verify a forged agent via `agents.profiles`
  (runtime registry) or the per-agent dir, not the inline openclaw.json list.
