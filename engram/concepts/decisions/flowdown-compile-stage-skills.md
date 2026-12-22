---
created: 2026-05-05
updated: 2026-05-21
---
# Flowdown Compile Stage Skills

## Decision

Flowdown compilation is split into explicit stage skills instead of one broad compiler skill.

The operator-facing entry skill is `flowdown-compile`. It creates a fresh
managed compile job for each compile/recompile attempt, then spawns the
coordinator. It must not compile inline.

The coordinator loads `flowdown-compile-coordinator` and creates coordinator-owned source/binding preflight plus two downstream worker tasks: compile/build, then validate/accept/deliver. Compile and validation must not be the same task. Validation, acceptance, and operator delivery are combined because acceptance and reporting are administrative follow-through after validation passes, not independent judgement stages.

The dedicated `flowdown-compiler` agent force-loads `nano-flow-compiler`, a role-only router under `plugin/skills-agent/worker/`. That nano skill routes the compiler agent to the correct stage skill:

- `flowdown-compiler-system` for the shared compiler-runtime model
- `flowdown-compiler` for artifact generation
- `flowdown-compiler-validation` for independent second-sweep validation
- `flowdown-build-acceptance` for mechanical registration after validation passes inside the same validate/accept/deliver task
- `flowdown-tools` for public runtime/gateway methods

2026-05-20 update: planning is now its own session. The coordinator first spawns a plan agent that loads `flowdown-compile-plan` and `flowdown-compiler-architect`, burns wide-context tokens deliberately, and writes `plan.md` as a normative spec. The compile worker then starts from fresh narrow context and executes that spec. The coordinator remains lifecycle owner and dispatcher, not designer or builder.

## Rules

- The compiler task produces source, config, schema, binding requirements, tests, compile report, build manifest, and evidence only.
- The compiler task must not accept, register, or start the build.
- The validate/accept/deliver task must be separate from compile/build and must return `PASS`, `BLOCKED`, or `FAIL` before any acceptance action.
- Acceptance/registration and the operator report happen in that same task only after validation passes.
- Missing required production bindings or provider config values block production acceptance.
- `llm:` property-name prefixes mark binding values that may be used as prompt text.
- Generated artifacts should use deterministic integrations directly and reserve LLM/agent calls for judgement.
- The coordinator must verify the plan-agent output before spawning the compile worker.
- The plan agent may spend tokens on broad skill/context discovery; the compile worker should inherit conclusions rather than exploration noise.
- Public compile skills must not cite internal sessions, Engram inbox paths, or private incident dates. Put archaeology in Engram, and put generic procedure in skills.
- The chat-side compile brief must route into this split explicitly. If it restates an older inline compile process, it can override the stage skills even when the skills are correct.
- The plan-agent starter pack is part of the architecture: it must load the architect guidance and write a normative `plan.md` before the narrow compile worker starts.

## Related UI

Flow config management now has a `Configs` tab in the Flow management area. It
lists and edits flow/provider JSON configs, can start the latest accepted build,
and can request a recompile/run path. Recompile attempts must create a fresh
managed compile job, not a new run inside a reused/shared compile job.

2026-05-05 update: Flowdown compile jobs must not use static keys,
deterministic keys, idempotency keys, or shared compile jobs. Every compile
attempt gets a fresh job id, coordinator session, validation trail, and
operator-visible result so different flows cannot share stale compile context.
Because `job_create` derives the job slug from the title when no slug is
provided and rejects duplicate slugs, Flowdown compile jobs must also use a
flow-specific unique title and an explicit unique slug for each attempt. Never
use a generic title such as "Compile Flowdown Flow".

2026-05-05 follow-up: a live compiler session showed contamination from a reused
generic compile job: `main-message-hash-reply` ran in a job workspace whose
plan still contained `simple-email-count` history, and the compiler read
`flows/simple-email-count/builds/...` as a template. That is invalid. A
coordinator must stop if the job plan/workspace mentions another flow's compile
history. A compiler must only reuse source-adjacent same-flow notes or same-flow
accepted build context. Sibling flow artifacts are not templates or evidence
unless the operator explicitly asks for cross-flow comparison.

## History

- 2026-05-05: Split compiler and validation/acceptance stages and made fresh compile jobs the default.
- 2026-05-20: Added dedicated plan-agent session and reusable architect pattern before compile-worker execution.
- 2026-05-20: E2E probes showed that chat-side brief text can defeat the split unless dispatch into the plan-agent and worker sessions is explicit.
- 2026-05-21: Added strict coverage and forcing-prompt lessons for coordinator-shaped flows.
