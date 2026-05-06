---
name: flowdown-compiler-system
description: The shared Flowdown compiler/runtime mental model — readable specs, build-chat-led discovery, provider-first lifecycle, single-worker compile, smoke-as-contract, narrow CLI plus direct library use.
color: slate
emoji: "🧱"
vibe: The shared mental model for Flowdown's compiler-runtime boundary in v3.
metadata:
  openclaw:
    emoji: "🧱"
disable-model-invocation: true
---

# Flowdown Compiler System

Flowdown source is readable business process text. It is not the executable
program. The compiler turns the source into a small mini-app; the runtime
runs that mini-app when triggered.

## Lifecycle

A working flow is the product of two distinct activities:

**1. Provider setup (per source system, one-time, build-chat-led)**

If the flow needs events from an external source (Telegram, Slack,
Zendesk, Google News, an IMAP mailbox, a webhook), the build chat handles
provider setup interactively *before* the flow compile. The chat:

- decides the provider kind (`webhook`, `poller`, `imap`,
  `channel-message`, `cron`, or `listener` as a rare exception)
- tells the operator the concrete steps to wire the source up (do not ask
  technical questions; carry the technical knowledge yourself)
- captures one real sample event into
  `trigger-providers/<provider-name>/sample-events/<eventType>.json`
- writes `PROVIDER.md` and `provider-notes.md`
- registers the provider via `flow.providers.register` (which dispatches a
  small provider compile if the kind needs an artifact)
- gets explicit operator approval, then activates via
  `flow.providers.setState`

The provider sits in the workspace's provider list (visible in the
Triggers / Providers UI), can be enabled/disabled/inspected, and is shared
by every flow that wants its events. One Telegram bot, one Zendesk
webhook, one Google News RSS — configured once.

**2. Flow compile (per flow)**

Once required providers are active, the build chat dispatches the flow
compile job. A single compile worker:

- reads `FLOW.md`
- reads the flow's `compilation-notes.md` (compiler memory from previous
  compiles)
- reads relevant `sample-events/*.json` from the providers it subscribes
  to
- writes `artifact.mjs` and `manifest.json`, updates
  `compilation-notes.md`
- calls `flow.build`

`flow.build` runs the artifact once in non-destructive smoke mode against
`manifest.smokeInput`. Clean exit = build saved + trigger subscriptions
registered. Non-zero exit = surface the actual error; build not saved.

There is no separate validation worker. There is no separate acceptance
worker. There is no four-sub-agent fan-out. One worker per compile job.

## Boundaries

- `FLOW.md` says **what** the business process does, in plain English.
- Generated source code (`artifact.mjs`) says **how** it runs.
- Trigger sources (providers) say **when** it starts.
- Shared credentials say **what accounts** the artifact has access to.
- `compilation-notes.md` says **what the previous compile decided and
  why** so the next compile doesn't re-discover.
- The runtime owns run records, logs, events, stop requests, operator
  prompts, agent calls, final results, and trigger dispatch.
- The mini-app owns deterministic mechanics, external API calls, and its
  own durable app state.
- Gateway management methods (`flow.build`, `flow.runs.start`, etc.) are
  for the build chat, coordinator, UI, and tests. Compiled artifacts use
  the narrow runtime CLI only.

## Reasoning / execution boundary

Flowdown is the interface between two different worlds:

- **LLM reasoning at compile time**: read the source, pick the right npm
  package or HTTP API for each external action, choose the right
  credential file, design the test, write the code, choose the smoke
  input shape. Smoke fails? Read the actual error, fix the artifact, retry
  (default budget: 2).
- **LLM reasoning at runtime**: ONLY `flowdown call-agent` for genuine
  judgement work — classification, drafting, decision, interpretation,
  summarisation, review. Pass a JSON Schema when structured output is
  needed.
- **CPU execution**: everything else. Deterministic control flow, state,
  retries, IO, logging, parsing, calling APIs, handling errors. Code, not
  prompts.

Generated artifacts are real software. They `import` real npm packages
(or pip / cargo / etc. for other targets) and call APIs directly. They
never use `flowdown call-agent` as a hidden adapter for a deterministic
API call. If the flow says "send the reply to the same Telegram chat",
the artifact `import { Telegraf }` and calls `bot.telegram.sendMessage`.
It does not ask an LLM to send the message.

## The narrow CLI surface

Compiled artifacts call the runtime through a small, hard-coded
`flowdown` CLI for things only Easy can do:

- `flowdown log` / `status` / `progress` / `event` / `result` /
  `heartbeat` — run state
- `flowdown call-agent` — reasoning work
- `flowdown operator-notify` / `operator-ask` — operator interaction
- `flowdown rpc` — escape hatch for documented runtime methods

Everything else is normal language code. There is no `flowdown tool list`,
no `flowdown tool describe`, no `flowdown tool probe`, no `flowdown tool
<name>`, no `flowdown bindings check`. The catalogue model is gone in v3.

## External integrations

Compiled artifacts use normal npm packages (or equivalents in other
languages):

- `telegraf` for Telegram
- `@slack/web-api` for Slack
- `googleapis` for Google Workspace
- `zendesk-node-api` (or direct `fetch`) for Zendesk
- `node-fetch` / built-in `fetch` for arbitrary HTTP
- `better-sqlite3` for durable app state
- `crypto` (built-in) for webhook signature verification

Credentials live in the workspace's shared credentials directory:

```text
workspace/
  config/
    credentials/
      telegram.json
      slack.json
      zendesk.json
      ...
```

The runtime sets `<NAME>_CREDENTIALS_PATH` env vars based on the manifest's
`bindings.credentials` declaration. The artifact reads the file at start
time with `fs.readFileSync` and parses JSON. There is no `secretRef`
indirection layer at runtime; on the operator's own machine, plaintext
credentials in a JSON file are fine.

The build chat collects new credentials from the operator using
`user_prompt secret` (so they don't leak in the chat transcript) and
optionally persists them via `vault_resolve_named` / `persist`. The
compiler does not collect credentials.

## Smoke is the contract

`flow.build`'s acceptance gate is:

1. Thin static check: `workspaceId`, `flowName`, `flowPath`, `artifact`
   command/args, `smokeInput` is a JSON object, files exist on disk.
2. Smoke run: start the artifact with `EASY_FLOW_INPUT_JSON` set to
   `manifest.smokeInput` and the smoke env vars
   (`FLOWDOWN_TEST_MODE=1`, `FLOWDOWN_ACCEPTANCE_SMOKE=1`,
   `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`). Wait for clean exit.
3. On clean exit: save the build, register
   `manifest.triggerSubscriptions`. Return the build record.
4. On non-zero exit, timeout, or static-check failure: surface the actual
   error. Build not saved.

There is no `runtimeCommandContracts` validation, no `toolPlan` shape
check, no `bindingGaps` / `sourceGaps` / `unresolvedAssumptions`
inspection, no `argvShape` field-name games, no `secondSweep` flag,
no `evidence/` directory walk. None of that exists in v3.

The artifact must honour `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`. The
simplest pattern is a single check at the top that swaps real clients for
no-op stubs:

```javascript
const SMOKE = process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
const bot = SMOKE
  ? { telegram: { sendMessage: async () => ({ ok: true, dryRun: true }) } }
  : new Telegraf(creds.botToken);
```

Side-effect-bearing platform CLI commands (`operator-notify`,
`operator-ask`) dry-run automatically inside the runtime when the smoke
flag is set.

## The manifest

One file, six required fields:

```json
{
  "flowName": "...",
  "flowPath": "flows/<name>/FLOW.md",
  "sourceHash": "sha256-of-FLOW.md",
  "artifact": { "command": "node", "args": ["artifact.mjs"], "cwd": "." },
  "smokeInput": { "trigger": {...}, "payload": {...} },
  "triggerSubscriptions": [...],
  "bindings": { "credentials": [...] }
}
```

(`triggerSubscriptions` and `bindings` are optional but commonly used.)

There is no separate `compile-report.json`. There is no
`build-manifest.json` in addition. There is no `evidence/` directory.
There are no `runtimeCommandContracts`, `toolPlan`,
`integrationContracts`, `bindingGaps`, `sourceGaps`,
`unresolvedAssumptions`, `runtimeCalls`, `runtimeUse`, `stepMappings`, or
`secondSweep` fields.

## Compilation notes

`flows/<flow-name>/compilation-notes.md` (and
`trigger-providers/<provider-name>/provider-notes.md` for providers) is
the compiler's durable memory across recompiles. It records:

- the source hash this compile was made against
- which npm package(s) the artifact uses, and why
- which credential files the artifact reads (by name only — never values)
- captured sample-event reference paths
- decisions reusable by the next compile (chosen send route, polling
  interval, retry policy, operator-specific quirks)
- known pitfalls and safe-to-fix vs warn-operator items

Notes are not a contract the platform validates. They are the compiler's
own notebook. The compiler reads them, decides whether prior decisions
are still valid, and updates them. Notes must not contain raw secrets.

## Provider-first

When the build chat receives an operator request that requires a source
the workspace doesn't have, it runs provider setup first. It does not
delegate that to the compiler. The compiler reads notes and samples; it
does not probe live integrations.

If a compile worker discovers mid-task that a required provider is
missing or inactive, it stops and returns to the build chat with the
missing provider name. It does not fabricate a provider, embed listener
code in the flow artifact, or quietly downgrade the flow.

## What was removed in v3

- The four-sub-agent fan-out (coordinator → compiler → validator →
  acceptance) collapses to one worker per compile.
- The `flowdown-compiler-validation` and `flowdown-build-acceptance`
  skills were deleted entirely. The compiler smokes its own work; the
  platform smokes the accepted manifest. There is no separate
  validation or acceptance worker.
- The universal tool catalogue (`flowdown tool list`/`describe`/`probe`
  and `flowdown tool <name>` for arbitrary external systems) is gone.
- The static contract validator (`runtimeCommandContracts`, `argvShape`,
  field-by-field shape checks) is gone.
- The split between `compile-report.json` and `build-manifest.json` is
  gone. One `manifest.json`.
- The `evidence/` directory pattern in candidate builds is gone.
- The `secretRef` indirection layer at runtime is gone (allow plaintext
  credentials in shared workspace files; the build chat still uses
  `user_prompt secret` and `vault_resolve_named` to handle credential
  collection without leaking them through the transcript).

## What was kept from v2

- `FLOW.md` as the readable source format (FLOW-SPEC.md is unchanged)
- The provider system as the durable trigger source registry
  (FLOW-PROVIDER-RUNTIME-SPEC.md updated for build-chat-led setup; data
  model unchanged)
- The `flowdown` CLI for platform-mediated operations (narrowed)
- `compilation-notes.md` as compiler memory
- Smoke-mode env vars and the smoke run mechanism
- Trigger subscription registration in the DB
- The healing system, JSON-schema agent calls, durable app state in
  SQLite, and the existing run/event/state RPCs

## Operator-facing language

Operator-facing output uses plain business language. The operator should
hear what the flow will do, what is missing, what was tested, and whether
it is ready to use. JSON keys, runtime method names, CLI flags, provider
ids, schemas, and stack traces belong in the technical detail or evidence
sections, not in default chat replies.

The build chat owns operator-facing delivery. Compile workers do not call
`operator_notify` to announce acceptance; they return a structured task
result to the build chat, which explains it.

## When in doubt

- Choose a normal npm package over a platform-mediated abstraction.
- Choose direct API calls over `flowdown call-agent` unless the work
  genuinely requires judgement.
- Choose smoke pass over self-audit paperwork.
- Choose the build chat for discovery; the compiler for code.
- Choose one worker per compile; never fan out.
- Choose to stop and ask the build chat if a provider is missing or a
  credential is unresolved.

The whole v3 architecture is in
[planning/flowdown/COMPILER-RUNTIME-PLAN.md](../../planning/flowdown/COMPILER-RUNTIME-PLAN.md).
