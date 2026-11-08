---
name: flow-router
description: "Route Flowdown-related requests to the correct workflow: explain flows, author or edit FLOW.md, lint or review source, compile with the compiler LLM, accept or run a build, set up providers/triggers, approve automation, or debug trigger/runtime failures."
color: violet
emoji: "🔀"
vibe: Keeps every Flowdown request on the right path, from authoring through compile, approval, runtime, and diagnostics.
metadata:
  player-one:
    emoji: "\U0001F500"
    always: false
    summary: "Entry point for Flowdown state-machine flows (FLOW.md) once that shape is chosen or the operator mentions flows, Flowdown or FLOW.md: explain flows, pick an approval, batch, webhook or fan-out pattern (flow-shapes), write or lint FLOW.md (flowdown), compile or recompile (flowdown-compile), test a built flow on real cases and record corrections in REVIEW.md (flow-test), copy a flow with other settings, one-shot callback URLs for Stripe or OAuth (flow-webhooks), providers, pause, resume or test-fire triggers, and debug a failed or stuck run. Never runs a flow in chat."
tier: core
tags: [routing, flowdown, flows, compiler, triggers, providers]
disable-model-invocation: true
---

# Flow Router

> **v6:** this is the **state-machine shape's** router — the lifecycle for
> deterministic, compiled flows. `flow-select` routes here once it picks the
> state-machine shape (the descriptor is `state-machine-flow`). The agent and
> llm-stepped shapes have their own routers (`agent-flow-router`,
> `llm-stepped-flow-router`).

Use this skill after `work-router` (via `flow-select`) has decided the request is a state-machine flow, or when the operator explicitly mentions flows, Flowdown, `FLOW.md`, triggers, providers, compiling, accepted builds, or flow runs.

This skill only routes. The detailed product model and Flowdown routing map live in `player-one-flows` under skill data. The catalogue of flow shapes (what each automates, the reference flow to copy, when to pick it) lives in `flow-shapes`. Read those when you need context, then use this skill to pick the next action skill.

If the user asks for a "quick job", "cron", or "schedule" but the work is a repeatable process with external checks, state, summaries, approvals, or notification logic, treat it as flow-shaped until `work-router` proves otherwise. Do not jump straight to cron tools just because the user used the word "job" or "every N minutes".

## Keep searching context as you go

Flowdown work — authoring, compiling, debugging, running, fixing
provider issues — touches a lot of surface area: skills, tools,
runtime verbs, channel adapters, contacts, providers, build state.
You will NOT have it all loaded.

Every time you move to a new stage (drafting → linting; compiling →
acceptance; runtime error → root cause; "why isn't the trigger
firing") **search context first**:

- `context_search` with the question or symptom you're chasing
  ("how do I declare an email trigger filter", "what does
  `pipeline outcome=reject` mean", "what tools exist for inspecting a
  flow_run") — find the skill that already covers it.
- the specific tool you need when you find a tool name you don't
  have yet (linter, lint helpers, runtime RPC calls,
  diagnostics).
- Re-search every time the problem shape changes. "Why is the flow
  stuck?" is a different search from "why didn't this email reply
  match the ask?" — don't try to brute-force a single load.

Loading more skills as you learn what THIS flow needs is the
expected mode, not a fallback. Missing the skill that already covers
a constraint and re-deriving it from shallow context is the failure
mode this rule exists to prevent.

## First Rule

Do not run or simulate `FLOW.md` directly in chat.

Flowdown works like this:

1. readable `FLOW.md`
2. lint
3. compile job managed by a coordinator (tell the user up front: this takes a while)
4. accepted build
5. **testing phase with the user** — run real cases, confirm the decisions AND the
   side effects; capture every correction to the flow's `REVIEW.md` (see "Build
   includes a testing phase" below)
6. runtime-managed artifact run
7. optional provider-triggered starts

If the user wants execution and no accepted build exists, create a compile job first.

## Compile/Recompile Rule

If the operator says "compile", "recompile", "build this flow", "regenerate the artifact", or "start it from this FLOW.md", treat that as background build work. Do not ask why unless the source file or workspace is unknown.

Load `flowdown-compile` and follow it. It owns the exact job shape, coordinator brief, and handoff rules.

The operator session must start a job. This is the only normal compile path. The coordinator owns status checks, validation, acceptance, and follow-up inside the job.

## Build includes a testing phase (do not stop at "accepted")

A compile finishing is **not** the finish line. One-shot compile is never reliable,
and "it compiled" is not "it does what the user meant" — decisions can be ungrounded
(the model guesses when a KB/calendar/roster is missing) and side effects may not
actually fire. So a build flows into a **testing phase with the user**:

1. **Set expectations.** When you kick off a compile, tell the user it takes a while.
2. **Test together after the build.** Run the flow on the user's REAL cases (the
   shape decides how: state-machine → fire the trigger / `flow_runs_start` + complete
   any operator/manager asks; agent → drive the conversation; llm-stepped → walk it
   via `flow_step`/the conductor). Confirm the DECISION **and** the side effect (the
   email/booking/record actually happened), not just that it ran.
3. **Capture every correction to `REVIEW.md`.** The flow dir carries a `REVIEW.md`
   next to `FLOW.md` — the operator's AUTHORITATIVE amendments: pre-flight dependency
   resolutions (which contact list is "the team", which calendar to book) and
   corrections from testing. Write each fix there. The compiler reads it and honours
   it over FLOW.md, so **corrections are never lost** and the next compile does not
   re-litigate them. (See the `flowdown` skill + `private-repo/1p/plans/flow-review/`.)
4. **Handle the back-and-forth.** Expect several rounds: test → user flags something
   wrong → record it in `REVIEW.md` → recompile (the coordinator picks up REVIEW.md
   automatically) → re-test. Pre-flight resolutions in `REVIEW.md` also stop the
   compile parking on an unanswered "which roster?" question.
5. **Don't waste the prior compile.** A recompile already reuses the human input
   (it reads `REVIEW.md`, so nothing the user decided is thrown away). The cheaper
   patch path that reuses the generated files for a small change is the next build —
   see `private-repo/1p/plans/flow-review/` (Piece 3, revise/patch on existing compile data).

A flow is "done" when the user's real cases behave correctly, grounded — not when a
one-shot acceptance smoke passes.

**This loop is packaged: load `flow-test`.** It owns the testing phase end to end —
run the user's real cases (shape-appropriately), show each decision + side effect in
plain language, capture every correction to `REVIEW.md` + a locked scenario, apply the
right-sized fix (`flow_patch` / revise / compile), re-test, and keep a durable
`TESTING.md` so the session resumes across tabs. Route here as soon as a build is
accepted, or when the user says "test / try / check / is it right" on a built flow.

## How Tools Fit In

Read `flowdown-tools` whenever the next action needs a concrete platform operation rather than just source editing or explanation.

Use it for:

- the managed compile job, build acceptance, and run-management methods
- starting, stopping, listing, or inspecting flow runs
- reading run events, logs, saved results, and diagnostics
- listing, registering, sampling, approving, activating, stopping, or restarting providers
- listing or test-firing trigger subscriptions
- inspecting provider events and provider state
- knowing what the runtime `flowdown` CLI is for inside generated artifacts and provider code
- knowing when not to use the runtime CLI, because the action belongs to runtime management methods

Do not make the operator or LLM guess the method names. If the task is "manage the Flowdown process", route to `flowdown-tools` so the agent knows which public methods exist and what each surface is for.

## Route By Intent

For full explanations of these routes, read `player-one-flows`.

| User intent | Next skill |
|---|---|
| Explain Flowdown or compare with jobs | `player-one-flows`, maybe `player-one-orchestration` |
| Decide if work should become a flow | `player-one-flows`, then `flowdown` if yes |
| Pick which shape a flow should be ("what kind of flow is this?", "which shape fits this process?", "is this an approval / batch / webhook / fanout?") | `flow-shapes` (the shape catalogue: what each automates, the reference flow to copy, when to pick it), then `flowdown` |
| New or edited `FLOW.md` | `flowdown` |
| Lint/review/preview source | `flowdown` (run `flowdown_lint`; load `flowdown-lint` if you want to see the exact LLM-check rules the linter applies, including K2's "extract instructional content to a skill" check) |
| Understand what the semantic linter checks before drafting (or to debug a K2 / C4 / Q1 warning) | `flowdown-lint` (the linter's own system prompt — same rules the LLM pass enforces) |
| **Inbound channel-message flow** ("when I get a Telegram/Slack/email/etc. message, do X") | `flowdown` then `flowdown-compile`. The channel adapter **already exists** at the Player One channel layer; messages flow into the EventDispatcher as `channel.message:<channel>` events. Author the FLOW.md, compile it, done. **Do NOT run `provider-setup` for already-configured channels. Do NOT load `communication` (that's for outbound to the operator). Do NOT grep runtime internals for routing tables.** If the operator wants the flow to *own* those messages rather than run alongside the agent's reply, that is the subscription's `handling` field: `flowdown-compiler-triggers` owns it, and it is an operator decision to put to them before the compile. |
| Compile into executable artifact | `flowdown-compile` |
| Accept or run a build | `flowdown-compile` (creates a managed compile job that smokes and accepts), then `flowdown-tools` for inspection |
| **Test a built flow with the user** ("test it", "try it", "let's check it", "is it doing the right thing") | `flow-test` (the testing-phase loop: run real cases grounded, show decisions + side effects in plain language, capture corrections to REVIEW.md + scenarios, patch + re-test, resumable) |
| **Variant of a built flow with different config** ("same flow but for sales", "a copy with these settings") | `flow_instantiate` (forks to a new name with binding overrides in seconds; source untouched; the variant is its own first-class flow) |
| Manage CLI, SDK, runtime methods, runs, providers, or diagnostics | `flowdown-tools` |
| **Flow needs an external service to call back** ("Stripe will tell me when the charge clears", "OAuth callback", "internal microservice ack", anything `webhook-then-approve`-shaped) | `flow-webhooks` (per-run one-shot URL at `/webhooks/{name}`). Distinct from `provider-setup` which configures persistent trigger sources, and from the `webhooks` skill which covers Player One's persistent agent-trigger hooks at `/hooks/<name>`. |
| Set up a trigger source the workspace doesn't have yet (Zendesk webhook, custom poller, IMAP mailbox, etc.) | `provider-setup` |
| Provider approval / activation | `provider-setup`, `flowdown-tools` |
| Trigger/provider failure | `trigger-debugging`, `flowdown-tools` |
| **The agent has gone quiet on a channel**, or a message reached nobody ("it stopped replying to emails", "that message vanished") | `trigger-debugging` (a flow claiming the message, the account's `inbound.unclaimed`, or an email pre-filter, in that order) |
| Unregister / pause / resume / test-fire a flow trigger (operator-driven trigger admin) | `flowdown-tools` (see "Trigger management — agent tools" section), then the `flow-triggers` toolset. Four tools: `flow_triggers_list`, `flow_triggers_unregister_flow` (keeps `FLOW.md` and build history), `flow_triggers_set_state`, `flow_triggers_fire`. Accepting a new build explicitly registers its current declarations, so there is no agent-facing re-register tool. |
| Debug a flow run ("why did this run fail / hang / loop?", inspect events, walk parent/child run tree, fire a run from chat) | `flowdown-tools` (see its "Run management — agent tools" section for the `flow-runs` toolset), then the `flow-runs` toolset. |
| Runtime/artifact failure | `flowdown`, `flowdown-compile`, `flowdown-tools`, then runtime healing evidence |
| Credentials/secrets | `nano-agent-security`, usually with `vault-router` |

If the route is ambiguous, read `player-one-flows` first and make a recommendation instead of asking the operator to classify the work.

## Do Not

- Do not duplicate the detailed instructions from the target skill.
- Do not hand-execute a flow by reading source steps.
- Do not turn one-off work into a flow unless repeatability, audit, approvals, or automation justify it.
- Do not put provider code, JSON trigger declarations, credentials, payload shapes, or cursors into `FLOW.md`.
- Do not activate providers from inference, silence, or dry-run success alone.
- Do not skip the compiler LLM for runnable artifacts.
- Do not load any per-kind worker skill (e.g. `flowdown-compiler-node`) in the operator session just to compile a flow. The operator session loads `flowdown-compile`, creates a background job, and the coordinator delegates to the `flowdown-compiler` agent.
- Do not use shell runtime calls, long blocking compile waits, cron jobs, or background process polling in chat. Compile/recompile belongs in a job.
