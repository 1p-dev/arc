---
name: flowdown-compiler-node
description: "Compile a Flowdown FLOW.md (or PROVIDER.md) into a Node.js artifact (artifact.mjs) that runs under Flow Runtime v4 — trigger + resume invocations, ask_human/ask_agent/ask_flow, in-process smoke tape, then call flow_build. Loaded by the flowdown-compiler agent when the target kind is `node` (the default). This file is the ROUTER — start here, then load the focused sub-skills you need (preflight, artifact, config, logging, credentials, triggers, contacts, providers)."
color: indigo
emoji: "🏗️"
vibe: Writes plain Node mini-apps from readable Flowdown specs — exit-and-resume on rt.await, schema-validated mediator replies, smoke-tested via tape replay.
---

# Flowdown Compiler — Node worker procedure (router)

This is the Node.js flavour of the worker procedure. The
flowdown-compiler agent loads it when the flow's compile target is
`node` (today's default and only kind). Future per-kind siblings
(e.g. `flowdown-compiler-python`, `flowdown-compiler-noderedish`)
will own the same role for other languages / frameworks.

Framing in `flowdown-compiler-system`. Surface reference (runtime
verbs, smoke contract, exit codes) in `flowdown-tools`. This skill is
the **router**: it tells you what to load based on what the flow
needs. The detail lives in the focused sub-skills listed below.

## What you'll find when you start

You're spawned as a worker by the compile coordinator. Your incoming
context:

- A **task brief** in the worker's job context naming the flow + the
  absolute path to its `FLOW.md`.
- A **`plan.md`** in the job workspace, written by a dedicated
  plan agent (using the `flowdown-compile-plan` skill, which loads
  `flowdown-compiler-architect` for the discover-then-spec
  pattern). Contains: which template to start from, the config
  inventory the artifact needs to expose, the schema per `ask_*`,
  the smoke tape payloads, the entry-point input schema (if
  direct-callable), any flow-specific gotchas, and a Learnings
  section. May link to sub-documents under `plan-details/` for
  large sections. Read it first; it contains the design decisions
  you'd otherwise re-derive in a shallower context.
- A **flow source dir** at `<workspace>/flows/<name>/` containing the
  `FLOW.md` and (often) prior `compilation-notes.md`,
  `bindings.json`, `bindings.smoke.json` from earlier compiles.

## Mode check FIRST — fresh compile vs EDIT an existing artifact

If the task brief says this is a **REVISE / UPDATE** of an already-built flow (and
`flows/<flow>/artifact.mjs` already exists), do NOT regenerate it from scratch:

1. **Read the existing `artifact.mjs` + `business-logic.mjs`** and the **revised
   `plan.md`** (the plan agent already updated it for this correction) + `REVIEW.md`.
2. **Make the MINIMAL targeted edit** with `edit` — change only what the correction
   requires (the new branch, the reworded step, the fixed condition). Touch the
   Coverage-Contract rows the change affects; leave the rest of the artifact byte-stable.
3. **Update/add the scenario** that locks in the corrected behaviour
   (`scenarios.test.mjs`), and refresh `compilation-notes.md` coverage for the changed
   rows.
4. **`flow_build`** to re-accept (same gate + smoke as a fresh build).

This is far faster than a from-scratch rebuild and keeps the working artifact intact.
A prompt-only / threshold-only / list-only change shouldn't even reach you — that's
`flow_patch` (config). You're here because the correction needs a code edit; make the
edit, don't rewrite. The rest of this skill (the DEFAULT below) is the from-scratch
path — use it for a fresh compile, or to (re)write a section the existing artifact
lacks.

## Your job: write the artifact (default), then verify

**DEFAULT (fresh compile): write the artifact yourself, per the `flowdown-compile-direct`
skill** — copy the closest reference flow, adapt it in chunks with
`edit`, run the tests, register with `flow_build`, then E2E. Load
`flowdown-compile-direct` and follow it; the rest of this skill (sub-skills,
verify, flow_build, references) supports that path.

Why not claw-code: claw produces correct code but its process-exit →
`flow_build` handoff is unreliable — it hangs alive without exiting, so the
build never registers (observed 3/3). It is now an OPTIONAL drafting helper
(see "Drive claw-code" below), never the critical path. The risk the old
claw-first design guarded against — the worker pattern-matching to old
examples instead of the v5 primitives — is now held off by copying the
reference flow verbatim first and by the `flow_build` gates, not by
isolating code-writing in claw.

The lifecycle:

1. **Read `plan.md`** (BLOCKING — see Step 0 below). It is the spec.
2. **Prepare the workspace.** Confirm `plan.md` + `FLOW.md` are on disk.
   Resolve the absolute paths to the things claw-code must read:
   - the catalogue: `<runtime>/lib/CATALOGUE.md`
   - the reference flow: `<runtime>/lib/examples/approval-request/`
     (every file — it is the shape to copy)
   - the primitive sources claw-code will use (per the plan's `## Primitives`)
   Find `<runtime>` with `find / -path '*/flowdown/runtime/js/lib/CATALOGUE.md' 2>/dev/null | head -1` and save it to NOTES.md.
3. **Drive claw-code** (see "Drive claw-code" below). Hand it the plan as
   the spec + an explicit read-list. It writes `artifact.mjs`,
   `business-logic.mjs` (+ any IO module), `business-logic.test.mjs`,
   `scenarios.test.mjs`, `manifest.json`, and the `bindings.*` files —
   then runs the unit tests + scenarios itself and iterates until green.
4. **Verify** (see "Verify the result"). Independently check: the artifact
   imports the primitives, `node business-logic.test.mjs` passes,
   `node scenarios.test.mjs` passes, and a quick smoke runs clean.
5. **Iterate.** If verification fails, drive claw-code again with the
   SPECIFIC failure as feedback. Go back and forth until it's right.
   Don't take over and hand-write the fix.
6. **`flow_build`** once verification is green. The server re-runs the
   same gates (coverage, reachability, primitive-usage, scenarios,
   smoke) and rejects if any fail.
7. **`task_complete`** with evidence (test output, build id).

## Drive claw-code

Drive claw through the **`claw-code` skill — its Pattern 2
(`sessions_spawn` + `cli_mirror`)** for this minutes-long run. That skill
owns *how* to invoke claw (the `OPENAI_*` env vars, `--model openai/proxy`,
`--dangerously-skip-permissions`, live streaming, the no-poll completion
handoff). Don't restate any of that here — load it and follow it.

What's compile-specific is the **prompt** and the **read-list**. `claw`
cannot load OpenClaw skills; it only reads files you point it at, in a
fresh context, so the read-list IS its entire knowledge:

- `<basePath>/plan.md` — the spec; implement exactly this (the plan already folds
  in any `REVIEW.md` amendments — see below)
- `<runtime>/lib/CATALOGUE.md` — primitive index + shape→reference table
- every file under the closest `<runtime>/lib/examples/<ref>/` — the shape to copy
- `FLOW.md` — the source
- `REVIEW.md` (if present) — the operator's AUTHORITATIVE amendments + corrections
  from prior testing. Where it conflicts with FLOW.md, REVIEW.md wins. The plan
  should already reflect it; honour it if you read the source directly. See
  `planning/flow-review/`.

Resolve `<runtime>` once: `find / -path '*/flowdown/runtime/js/lib/CATALOGUE.md' 2>/dev/null | head -1`. Hand claw this prompt, wrapped in the claw-code Pattern 2 invocation:

```
sessions_spawn {
  task: "Run claw via the claw-code Pattern 2 cli_mirror invocation (it owns the env vars, --model openai/proxy, --dangerously-skip-permissions, --output-format json), cd'd into <flow-dir>, with this prompt:\n\n'Read these files first, in order: <basePath>/plan.md (the spec — implement exactly this), <runtime>/lib/CATALOGUE.md, every file under <runtime>/lib/examples/approval-request/ (the reference shape to copy), and FLOW.md. Then write a v5 Flowdown artifact as SEPARATE files, mirroring the reference layout — NOT one monolithic file, and do NOT collapse artifact.mjs into a thin shim that re-exports one big module: artifact.mjs (orchestration / wake-loop ONLY — the dispatch and primitive wiring live here directly), business-logic.mjs (pure rules — validation, formatting, decisions), a dedicated module per external IO surface (e.g. accounting-api.mjs / tickets-api.mjs / email-io is NOT allowed — use HumanConversation for email), business-logic.test.mjs (unit tests for the pure rules), and scenarios.test.mjs (drive the artifact through the primitives test hooks — ScenarioRunner from flowdown-runtime/scenario-runner, or AgentConversation.__test.feed + resetConversationTestState directly). Import primitives as bare specifiers (flowdown-runtime/inbound, /conversation, /state, /fanout). Route inbound via normaliseInbound + an AgentConversation router — never regex on text. Then run node business-logic.test.mjs AND node scenarios.test.mjs; fix and re-run until BOTH pass with zero failures. IMPORTANT: the bash tool timeout is in MILLISECONDS — for node test runs omit the timeout (it then runs unbounded) or pass at least 120000; NEVER pass a small number like 10 or 30 (that means 10ms/30ms and the command is killed instantly, which makes you loop and hang). Once both test files report zero failures, you are done — exit; do not keep re-running.'\n\nReport: claw exit status, files changed, and the final test output from the JSON envelope. One run only — do not loop.",
  label: "claw: compile <flow-name>",
  model: "anthropic/claude-haiku-4-5-20251001",
  runTimeoutSeconds: 1800
}
```

`sessions_spawn` returns a run id immediately. End your turn; when the
subagent finishes you receive a completion handoff with claw's result.
Then move to Verify.

Plan's `## Primitives` and `## Scenarios` sections tell claw-code which
primitives and which behavioural cases to implement — they're in
`plan.md`, which claw-code reads.

## Verify the result

After claw-code returns, independently verify (don't trust its self-report):

```
exec {
  command: "cd <flow-dir> && echo '--- imports ---' && grep -nE 'flowdown-runtime/(inbound|conversation|state|fanout)' artifact.mjs && echo '--- unit ---' && node business-logic.test.mjs && echo '--- scenarios ---' && node scenarios.test.mjs",
  pty: false,
  yieldMs: 60000
}
```

Pass criteria: artifact imports the primitives, both test files exit 0.
If anything fails, capture the exact error and drive claw-code again with
it. Budget: keep iterating until green (the back-and-forth is the point).

## Then call flow_build

`flow_build` is **fire-once-per-verified-artifact**, the ONLY tool call
in its turn (never parallel with reads/execs — the parallel-emit misfire
puts placeholder args in flow_build and pollutes `flow_builds`). The
server re-runs every gate: coverage contract, reachability,
primitive-usage, `scenarios.test.mjs`, then smoke. Built = saved +
triggers registered. Rejected = read the error, drive claw-code to fix,
re-verify, call `flow_build` again.

Before the call, read your args back: `artifact.command === "node"`?
`workspaceId` a real UUID? `flowPath` absolute under the real flow dir?
`smokeRuns`/`smokeTape` populated? Any "no" → you're about to misfire.

## Trigger rows: don't touch — they auto-sync

Accepting a new `flow_build` for the same workspace+flow deletes
stale `flow_trigger_state` rows and inserts the new manifest's rows
in one step. You do NOT need a pre-compile cleanup pass and you do
NOT need to call `flow_triggers_*` tools from here — the
delete-then-insert sweep inside `registerFlowTriggerStatesForFlow`
makes manual cleanup redundant.

## Step 0 (BLOCKING): read `plan.md` before anything else

Your spawn prompt names the absolute path to `plan.md`
(`<basePath>/plan.md`). Read it from disk RIGHT NOW, before you load
any sub-skill, before you read the FLOW.md, before you touch the
workspace. The coordinator did the design thinking; your job is to
execute it. Re-deriving in a shallower context than the coordinator
had is the failure mode this skill exists to prevent.

```text
workspace_read_file({ workspaceId, basePath, path: "plan.md" })
```

**If the file is missing, empty, or only contains section headings
with no body** — stop. Do not start compiling. The plan agent
failed (or the coordinator dispatched you without verifying its
output). Call `task_fail` with reason `"plan.md missing or
incomplete — the plan agent's output was not verified, see
flowdown-compile-coordinator § Verify the plan before Spawn 2"`
and let the coordinator re-spawn the plan agent. Don't guess
your way through.

Also follow any links to sub-documents under `plan-details/` (the
plan agent may have split large sections out). Read those too;
they're part of the plan.

After reading, keep `plan.md` open in your context (re-reference as
you go); every design decision the worker would otherwise make on
its own is sitting there as a written answer.

## Sub-skills — load only what you need to verify / decide

You do NOT write the artifact, so you do NOT need `flowdown-compiler-artifact`
to write code. Load a sub-skill only when YOU need it to VERIFY claw's output
or to make a decision the plan left open.

Load relevant ones in ONE call when verification or a decision needs them:

```text
skills_load({names: [
  "flowdown-compiler-preflight",
  "flowdown-compiler-artifact",
  "flowdown-compiler-config",
  "flowdown-compiler-logging",
  // plus any conditional ones from the table below
]})
```

**Always load** (every flow compile):

| Sub-skill | Why every compile needs it |
|---|---|
| `flowdown-compiler-preflight` | The 4 mandatory gates before `flow_build` (static script scan, credential file existence, env-var wiring, real-helper dry-run). Smoke alone doesn't catch this class of failure. |
| `flowdown-compiler-artifact` | Manifest contract (incl. `entryPoint` for direct-callable flows), smoke tape responsibilities, `flow_build` call shape, worker-context anti-patterns, runtime contract (three-way `rt.reason` branch — `trigger` / `resume` / `direct` — `main()` shape, smoke guards, long-loop patterns), shared helpers (`validateEntryPointInput`, `sanitiseAgentText`, ...), gotchas. |
| `flowdown-compiler-config` | What goes in `defaultConfig` (everything operator-tunable), what stays in code (control flow, schemas), per-call entry-point args (NOT config), what NEVER goes in config (secrets), files the compiler emits, durable state. |
| `flowdown-compiler-logging` | Required log points, helper-script log relay, operator-tunable `config.logLevel`. Dense logging is mandatory — silent happy-path runs are broken on their own merits. |

**Load conditionally** based on what's in the FLOW.md:

| Sub-skill | Load when |
|---|---|
| `flowdown-compiler-credentials` | The flow needs external-service credentials (`process.env.<X>_TOKEN`, etc.) OR references skills via `**RUN SKILL:**` |
| `flowdown-compiler-triggers` | The flow connects to an external service (Zendesk, Stripe, GitHub, etc.) — decides webhook vs polling and offers programmatic webhook registration |
| `flowdown-compiler-email-channel` | The flow triggers on inbound email OR sends email — self-loop guard, allowFrom allowlist, UID cursor (not \\Seen), subject-prefix loop protection, inbound payload shape |
| `flowdown-compiler-contacts` | The flow talks to people (`**ASK OPERATOR:**`, named-person sends, `channel:operator`, contact ids) — verifies contacts before emitting `target:{kind:"contact"}` |
| `flowdown-compiler-providers` | Source is a `PROVIDER.md` (different mode entirely) OR the flow targets a specific channel kind (email/telegram/etc. — per-channel reference docs) |

## Start from the closest reference flow

claw-code starts each artifact by copying the closest **v5 reference
flow** under the runtime's `lib/examples/` directory (the same place as
`approval-request`). Each reference is complete + tested (artifact +
business-logic + scenarios + manifest + bindings) and uses the primitives
correctly. Read `<runtime>/lib/CATALOGUE.md` for the shape→reference table,
then read the chosen flow's `README.md` + source.

Resolve the install-local path by filename (works on any install):

```bash
find / -path '*/flowdown/runtime/js/lib/examples/approval-request/README.md' 2>/dev/null | head -1
```

| Reference flow | Shape |
|---|---|
| `approval-request` | Read a human message → LLM-classify → ask a human to approve → act (external API + webhook-wait). Default for human-facing flows. Covers operator-approval, agent-classify, and customer-conversation shapes. |
| `batch-report` | Cron/timer → process N items with no human → digest. Also the monitoring-a-feed shape (poll + `useState` diff). |
| `webhook-triggered` | Persistent webhook trigger — each inbound POST starts a new run. |
| `sub-flow-compose` (+ `-child`) | Call another flow via `rt.askFlow`, act on its typed result; child is direct-callable. |
| `race-asks` | Fire a human ask AND an agent ask in parallel, proceed with whichever answers first. Uses the SDK race primitive `flowdown-runtime/race` — `fireRaceAndSuspend(rt, {ref, schema, human, agent})` in the trigger (then `return` plain — NEVER `rt.result` after it) and `resolveRaceWinner(rt)` in the resume (returns `{winner: human\|agent\|timeout\|unknown, payload, ref}`). Do NOT hand-assemble the fire/persist/await/decode — the primitive owns it. |
| `cli-inspect` | Run whitelisted local CLI tools (allowlist + `execFile`, no shell) and funnel output to an LLM. |

Do not write from scratch — the reference encodes the gotchas. Copy it,
then adapt the schemas, business-logic, config, and scenarios to THIS
flow's spec (the plan). The webhook-then-approve one-shot pattern lives
inside `approval-request` (register + awaitMatch); the persistent-trigger
variant is `webhook-triggered`.

### References are a shortcut, not the boundary

If the closest template still doesn't match what the flow needs, write
the artifact as ordinary Node code. The runtime verb surface (the 12
verbs in `flowdown-tools`) is the only platform-mediated surface.
Everything else — Zendesk, Stripe, GitHub, AWS, Notion, GraphQL
endpoints, arbitrary HTTP APIs — is normal language code:

- `import` a real npm package (e.g. `import { ZendeskClient } from
  "node-zendesk"`) or `fetch` directly
- Read the service's credentials from the `<NAME>_CREDENTIALS_PATH`
  shared workspace file (see `flowdown-compiler-credentials`)
- Honour `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1` by stubbing the
  real client during smoke
- Call the service's API and translate to whatever the flow needs

There will never be a platform tool for every integration — that's why
the reference flows cover the common shapes and the pattern above covers
the long tail. The build chat captured a real sample event during provider
setup; use that to know the inbound shape, write the artifact, smoke
it. No probing live services from the compiler.

## Compilation notes

Always update `compilation-notes.md` for the current source hash BEFORE
calling `flow.build`. Use the **`flow_compilation_notes`** tool — never
raw `write` for these files. The tool takes structured input and lays
the markdown out in the canonical shape; raw `write` lets prose
paraphrases of the operator's request and invented integrations slip
in.

```
flow_compilation_notes({
  flowName: "<flow>",
  sourceHash: "<hash you computed>",
  packages: [{ name: "imapflow", why: "IMAP APPEND-to-Drafts" }, ...],
  credentials: [{ name: "imap.json", why: "Gmail login for drafts" }],
  samples: ["sample-events/channel.message.json"],
  decisions: [
    "Send route: append to operator's Gmail Drafts via IMAP, never SMTP",
    "Filter: subject contains 'test' case-insensitive",
    "ask_human target: kind:'operator' (resolves via contacts directory)",
    "Smoke tape: covers approve and decline branches via smokeRuns"
  ],
  pitfalls: [
    { kind: "safe_to_heal", description: "Wrong Drafts folder name (try \\Drafts, then Drafts, INBOX/Drafts, [Gmail]/Drafts)" },
    { kind: "warn_operator", description: "Any change that would send mail automatically instead of draft-only" }
  ],
})
```

The tool requires `sourceHash`. Everything else is optional but the
more you fill in, the more useful the notes are next compile. The same
tool writes `provider-notes.md` when you pass `providerName` + `kind:
"provider"`.

Read existing notes before writing. Reuse decisions still valid for
the current source; replace what's stale. Never put raw secrets in
notes.

## When something is missing

- Provider not registered or inactive → stop, return the missing
  provider name to the build chat. Don't fabricate a provider, don't
  embed listener code in the flow artifact.
- Sample event not captured → stop, return to the build chat.
- Credential file missing → stop, return to the build chat with the
  service name.
- Operator-choice gap (which schedule, which addresses, etc.) → stop,
  return the question to the build chat in plain English.
- Contacts directory has no primary operator AND the FLOW.md uses
  generic operator references → stop, return to the build chat. The
  build chat can use `contacts_manage` with the operator to add
  themselves before re-trying compile.

The build chat owns operator conversations. The compiler writes code.
