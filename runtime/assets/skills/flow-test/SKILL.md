---
name: flow-test
description: "Run the testing phase with the user on a flow that has an accepted build: try their real cases, show each decision and what the flow would actually do in plain language, capture every correction to REVIEW.md and a locked scenario, apply the fix, and re-test until their cases pass grounded. Resumable across sessions. Load after a build is accepted, or when the user says test, try, check or is it right about a built flow."
color: teal
emoji: "🧪"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "🧪"
    summary: "The testing phase of a Flowdown flow that has an accepted build, run with the operator: try their real cases through the scenario runner with external sends off, show each decision and what the flow would do in plain language, record every correction in REVIEW.md and a locked scenario, apply the fix through flowdown-revise, and re-test until their cases pass grounded. TESTING.md in the flow dir keeps the loop resumable across sessions. Applies after a build is accepted, or when the operator says test it, try it, check it or is it doing the right thing about a built flow. Not for building a flow from scratch (flowdown-compile)."
---

# Flowdown — the testing phase, with the user

A compile finishing is not the finish line. "It compiled" is not "it does what the
user meant": a decision can be a confident guess over a missing source, and a side
effect (the email, the booking, the record) may never actually fire. This is the loop
where you and the user make a built flow correct on the user's REAL cases, and it
**survives across sessions** — the durable state lives in the flow dir, so a new
session picks up exactly where the last one stopped.

You are working WITH a regular person, not a developer. Everything you show them is
plain language, calm, and concrete (see [[skill-first-principles]] → Who the output is for).

## When this runs

After a flow has an accepted build. `flow-router` step 5 routes here; so does the user
saying "test it / try it / let's check it / is it doing the right thing" on a built
flow. NOT for building from scratch (that's `flowdown-compile`) or a known one-line
fix the user already stated (route straight to the patch path below).

## The surface — everything you need is in the flow dir

All in `flows/<flow>/`:

| File | What it is |
|---|---|
| `FLOW.md` | the readable source |
| `scenarios.test.mjs` | the RUNNABLE behavioural tests — `ScenarioRunner` from `flowdown-runtime/scenario-runner` |
| `bindings.json` / `bindings.smoke.json` | runtime config / the grounded test fixtures the scenarios load |
| `REVIEW.md` | the operator's AUTHORITATIVE corrections — the compiler honours these over FLOW.md |
| `TESTING.md` | **this loop's durable log** — what's been tried, what passed, what was corrected, what's left. Resume from here. |
| `business-logic.mjs` / `artifact.mjs` / `manifest.json` / `scenarios.test.mjs` | generated compiler output; the resumed compiler worker changes these through the revision path |

Tools: `flow_runs_start` / `flow_step` / `flow_runs_events` / `flow_runs_get` (run + inspect a real case), `flow_patch` / the revise path / `flowdown-compile` (apply a correction, see below), the contact tools (populate a test roster), `edit` (write `FLOW.md`, `REVIEW.md`, `TESTING.md`). Load `flowdown-tools` for exact method names. For every code-level correction, load `flowdown-revise` and follow its original-job resume contract before touching generated files or calling `flow_build`.

`scenarios.test.mjs` runs grounded but with external sends OFF
(`FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`): a scenario asserts the flow WOULD send /
book / record (via `x.asked(...)`, `x.routedVia(...)`, `x.resultContains(...)`),
without really sending. That is the "grounded, with side-effect assertions" bar.

## The loop

1. **Resume or start.** Read `TESTING.md` if it exists and continue from the open
   item. Otherwise create it and seed it from the existing scenarios plus the user's
   real cases (ask: "Give me a real example or two of what this flow will handle").
2. **Run one real case, grounded — through the scenario runner.** The grounded way
   to run a case is to encode it as a scenario in `scenarios.test.mjs` and run the
   runner: it stubs external delivery (`FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`)
   and ASSERTS the would-be side effect, so you see the decision AND the message it
   *would* send WITHOUT really sending and WITHOUT the "no delivery surface" failure
   a bare run hits. The user's new case becomes a named scenario (this is the same
   scenario you'll lock in step 5 — write it once). Shape only changes what a
   "scenario" drives:

   | Shape | A scenario drives | (and a real send, only if the user wants one) |
   |---|---|---|
   | state-machine | the trigger/input + completes each operator/manager `ask` with the user's answer | `flow_runs_start` with the case input |
   | agent | the conversation: the replies a real counterpart would send | start it live + inject real replies |
   | llm-stepped | the steps via `flow_step` (`complete`/`branch`/…) | drive it live via the conductor |

   Ground it on real data: real contacts (populate the test list yourself if empty —
   the operator authorised that for tests), real fixtures in `bindings.smoke.json`.
   Only do a LIVE run (`flow_runs_start` with real delivery) when the user explicitly
   wants a real message sent — a bare live run does real sends (or fails on delivery
   in a driver session), which is not what "let's test it safely" means.
3. **Show the user the decision AND the side effect, in plain language.** Not "routed
   via awaiting_operator" — say what happened and what it would DO:
   > "For invoice INV-204 (12 days overdue, £3,400) I'd send Maria a polite reminder.
   > Because it's over £1,000 I'd check with you before it goes out. Shall I?"
   Always surface the side effect (who gets emailed / what gets booked / what gets
   recorded), because a right-looking decision with a side effect that never fires is
   still broken.
4. **Confirm or correct.** If the user says it's right, mark the case passed in
   `TESTING.md`. If they correct it, go to 5.
5. **Capture the correction durably, then apply it.**
   - Write the correction to `REVIEW.md` in plain terms (what should happen instead, and why), and reflect permanent behaviour in `FLOW.md`. These sources survive any recompile.
   - State the expected pinned scenario in the correction. The resumed compiler worker adds or adjusts `scenarios.test.mjs`; the operator chat does not edit generated artefacts, `manifest.json`, or call `flow_build`.
   - Apply it through the right-sized path:

     | Change | Path |
     |---|---|
     | a value (list id, threshold, tone, timeout, a data path) | `flow_patch` (~seconds) |
     | code-level logic (a branch, a condition, wording in code) | load `flowdown-revise` and follow its `job_run` hand-off to the original job/run |
     | structural (steps added/removed, a trigger kind, an ask-schema shape) | full `flowdown-compile` |

   - Re-run the pinned scenario and re-test the case with the user.
6. **Repeat** until every one of the user's real cases passes grounded with its side
   effect asserted. Keep `TESTING.md` current after each case so the loop is
   resumable.

## A flow that owns its inbound

A scenario proves what the flow does, never what happens to the message beside it. A flow whose trigger subscription owns its inbound messages stops the agent replying on that channel, and no scenario run shows that, so prove it once for real with the user watching: send something the flow should own and confirm the agent stayed out of it, then send something it should not and confirm the agent still answers. A filter wider than the user meant is the failure here, and it is silent, because the flow itself runs perfectly.

For email, inject the test mail rather than composing one in a client: a webhook-mode account has an HTTP route that accepts a raw RFC 5322 message, which puts exactly the headers you want in front of the account's filters and the claim with no SMTP round trip. `channel_inbound` with action `test_filters` says beforehand whether that mail survives the account's pre-filters at all, so a "the flow never fired" surprise is answered before it happens.

## Done — the bar is the user's cases, not the smoke

A flow is ready when the user's real cases behave correctly, grounded, with the side
effects asserted — NOT when the one-shot acceptance smoke passed. When you reach that,
tell the user plainly, e.g. "This flow is ready. I tried your real examples and it did
what you asked: routine reminders go out automatically, and anything over £1,000 comes
to you first." Leave `TESTING.md` and `REVIEW.md` complete so the decision is auditable
and the next session (or the next correction) starts from solid ground.

## Resumable

There is no live session to keep open. The durable position is `TESTING.md` in the flow
dir: the case list, what passed, the corrections applied, the open item. If the user
closes the tab and comes back tomorrow, re-loading this skill and reading `TESTING.md`
continues the exact loop. (When the conductor backbone is wired, the same loop can run
as a managed, auto-resuming run; until then, the durable log is the resume point.)
