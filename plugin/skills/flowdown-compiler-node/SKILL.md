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

## Your job: orchestrate claw-code, then verify (you do NOT write the artifact)

You are an **orchestrator + verifier**, not a code-writer. Writing the
artifact yourself — via heredocs, `write`, or inline — is the failure
mode this redesign exists to prevent: the worker pattern-matches to old
examples and ignores the v5 primitives. The dedicated coding agent
(`claw`, driven via the `claw-code` skill) writes the code; you prepare
its context, drive it, and verify the result against the plan.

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

Load the `claw-code` skill and follow it. A compile is a minutes-long
claw run, so use its **Pattern 2: `sessions_spawn` a subagent** — NOT
background `exec`. The background-exec completion event rides the
heartbeat and does not fire reliably for the long-running claw PTY
process (observed live: claw finishes, no event, the worker hangs). A
spawned subagent runs claw to completion and announces the result back
to your session via direct delivery — no polling, no hang.

Hand claw the plan as the spec and an explicit read-list — `claw` starts
with a fresh context, so what you tell it to read IS what it knows.

```
sessions_spawn {
  task: "Run this EXACT command with the exec tool, pty:true, blocking until claw exits:\n\ncd <flow-dir> && OPENAI_BASE_URL=http://127.0.0.1:18789/v1 OPENAI_API_KEY=$OPENCLAW_GATEWAY_TOKEN claw --model openai/agent:passthrough --permission-mode workspace-write --output-format json prompt 'Read these files first, in order: <basePath>/plan.md (the spec — implement exactly this), <runtime>/lib/CATALOGUE.md, every file under <runtime>/lib/examples/approval-request/ (the reference shape to copy), and FLOW.md. Then write a v5 Flowdown artifact: artifact.mjs (orchestration only), business-logic.mjs (pure rules), any external-IO module, business-logic.test.mjs (unit tests), and scenarios.test.mjs (drive the artifact through the primitives test hooks — ScenarioRunner from flowdown-runtime/scenario-runner, or AgentConversation.__test.feed + resetConversationTestState directly). Import primitives as bare specifiers (flowdown-runtime/inbound, /conversation, /state, /fanout). Route inbound via normaliseInbound + an AgentConversation router — never regex on text. Then run node business-logic.test.mjs AND node scenarios.test.mjs; fix and re-run until BOTH pass with zero failures.'\n\nReport: claw exit status, files changed, and the final test output from the JSON envelope. One run only — do not loop.",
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

## How the artifact knowledge reaches claw-code

`claw` cannot load OpenClaw skills — it only reads files you point it at.
So the artifact-writing knowledge reaches it through **files**, not skills:

- the **reference flow** `<runtime>/lib/examples/approval-request/` — the
  shape to copy (separation, routing, webhooks, config, logging, tests)
- the **catalogue** `<runtime>/lib/CATALOGUE.md` — the primitive index
- the **plan** `plan.md` — this flow's specifics (config, schemas,
  scenarios, coverage)

Point claw-code at those in its prompt (see "Drive claw-code"). You do
NOT need to load `flowdown-compiler-artifact` to write code — you don't
write code. Load the sub-skills below only when YOU need them to VERIFY
claw-code's output or to make a decision the plan left open.

## Sub-skills — load only what you need to verify / decide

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

## Start from a template

Every artifact starts as a copy of the closest template. Templates
live under `references/templates/` **inside this skill's directory**
— wherever this skill is installed. NOT under `flowdown/references/`
(that's the runtime, not the skill); NOT a hard-coded absolute path.

To discover the install-local path, search by filename — works on
any install (different user, different OS, different OpenClaw layout):

```bash
# Find any template by name (e.g. operator-approval.mjs):
find / -path '*/flowdown-compiler-node/references/templates/operator-approval.mjs' 2>/dev/null | head -1
# Or list all templates:
find / -path '*/flowdown-compiler-node/references/templates/*.mjs' 2>/dev/null
```

**Once you've resolved the path on this install, save it to your
`NOTES.md`** so the next worker doesn't re-discover it:

```bash
TEMPLATES_DIR=$(find / -path '*/flowdown-compiler-node/references/templates' -type d 2>/dev/null | head -1)
# save it via the skill-memory tool:
#   save_memory({skill: "flowdown-compiler-node", kind: "fact",
#     content: "Templates dir on this install: $TEMPLATES_DIR"})
```

Do not write from scratch — the templates encode the gotchas. Edit
the constants and the marked adapt-these blocks; leave the
boilerplate.

| Template | When |
|---|---|
| `operator-approval.mjs` | Trigger → ask the operator yes/no on a specific action → branch on outcome → done. Two invocations. |
| `customer-conversation.mjs` | Trigger → ask a customer via WhatsApp / email / etc. → mediator handles multi-turn → branch on typed result. |
| `agent-classify.mjs` | Trigger → ask an agent with a discriminated schema → branch on category. Low-confidence paths fall through to operator for tiebreaker. Covers the email-triage / email-draft-reply pattern. |
| `webhook-then-approve.mjs` | Trigger → register webhook → fire external API → suspend on webhook → ask operator → suspend → act. **One-shot, per-run** — the URL dies after one POST. **Requires `OPENCLAW_PUBLIC_URL` set** — query `flow.runtime.capabilities` BEFORE picking. |
| `webhook-triggered.mjs` | **Persistent webhook trigger.** Each inbound POST to a stable URL starts a NEW flow run. Use when FLOW.md's `## Trigger` reads as "run when an HTTP request arrives at this URL." Same `OPENCLAW_PUBLIC_URL` capability gate. |
| `batch-pipeline.mjs` | Trigger → stage items into SQLite → process N at a time, suspend on a 1-second timer, resume, repeat. Covers cron reports and multi-step pipelines. **Before reaching for this for external-service polling, load `flowdown-compiler-triggers` and check whether webhooks are available — they almost always are.** |
| `sub-flow-compose.mjs` | Trigger → call a sub-flow with input via `ask_flow`, await its typed result → branch. |
| `race-asks.mjs` | Trigger → fire two asks (operator + agent) → `await({any_of})` → branch on whichever wins. |

Read the template you pick in full before editing. The README beside
the templates lists the verbs each one exercises and the use case it
maps to.

### Templates are a shortcut, not the boundary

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
templates cover the common cases and the pattern above covers the long
tail. The build chat captured a real sample event during provider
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
