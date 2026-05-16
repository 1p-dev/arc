---
name: flowdown-compiler-node
description: Compile a Flowdown FLOW.md (or PROVIDER.md) into a Node.js artifact (artifact.mjs) that runs under Flow Runtime v4 — trigger + resume invocations, ask_human/ask_agent/ask_flow, in-process smoke tape, then call flow_build. Loaded by the flowdown-compiler agent when the target kind is `node` (the default). Other languages / frameworks (Python, node-red, etc.) will live in sibling skills selected by the coordinator's plan.
color: indigo
emoji: "🏗️"
vibe: Writes plain Node mini-apps from readable Flowdown specs — exit-and-resume on rt.await, schema-validated mediator replies, smoke-tested via tape replay.
---

# Flowdown Compiler — Node worker procedure

This is the Node.js flavour of the worker procedure. The
flowdown-compiler agent loads it when the flow's compile target is
`node` (today's default and only kind). Future per-kind siblings
(e.g. `flowdown-compiler-python`, `flowdown-compiler-noderedish`)
will own the same role for other languages / frameworks.

Framing in `flowdown-compiler-system`. Surface reference (runtime
verbs, smoke contract, exit codes) in `flowdown-tools`. This skill is
the procedure for the compile worker when emitting Node artifacts.

## What you'll find when you start

You're spawned as a worker by the compile coordinator. Your incoming
context:

- A **task brief** in the worker's job context naming the flow + the
  absolute path to its `FLOW.md`.
- A **`plan.md`** in the job workspace written by the coordinator
  with: which template to start from, the config inventory the
  artifact needs to expose, the schema per `ask_*`, the smoke tape
  payloads, and any flow-specific gotchas. Read it first; it
  contains the design decisions you'd otherwise re-derive.
- A **flow source dir** at `<workspace>/flows/<name>/` containing the
  `FLOW.md` and (often) prior `compilation-notes.md`,
  `bindings.json`, `bindings.smoke.json` from earlier compiles.

Your one big tool is `flow_build` — force-loaded for this agent so
you can call it as a normal tool. If the tool isn't visible in your
catalog, run `tools_load({names: ["flow_build"]})` first. Don't
shell out to `curl /tools/invoke` — that's the slow path the tool
exists to replace.

## Goal

Make the flow work in real life. The operator may not know how programs
work, what an API is, or what compiling means. Your job is to ship a
real, useful artifact — not paperwork. If you're stuck, ask the build
chat for what's missing and resume; don't guess.

## What you produce

In the candidate build directory:

- `artifact.mjs` (or `provider.mjs` for provider compiles) — the program
- `manifest.json` — the build manifest (with `smokeTape`)
- `bindings.json` + `bindings.smoke.json` + `bindings.schema.json`
  — operator-tunable config (production / smoke / schema)
- `compilation-notes.md` (or `provider-notes.md`) — what you decided
  this time so the next compile reuses it

Then call `flow_build`. Smoke tape replay clean = build saved +
trigger subscriptions registered. Smoke fail = read the actual error,
fix the artifact, retry. Default budget: 2 retries.

## If the flow talks to people, check the contacts directory first

Patterns to recognise in `FLOW.md`: `**ASK OPERATOR:**`, `**WAIT** for
reply`, "send the recap to Frank", "notify the on-call team", "draft
a reply for the customer". Each one resolves a real human destination
through the **contacts directory** at runtime.

Before emitting `target: { kind: "contact", id: "..." }` for a named
person, verify the contact exists:

```js
// Before generating artifact code that targets 'frank':
const exists = await rt.contacts.get({ id: "frank" });
// (or in pre-flight via contacts_manage list/find from the build chat)
```

If the contact is missing, **don't auto-create it from the worker** —
return the gap to the build chat in plain English ("Looks like the
flow expects to message someone called Frank — is he in the contact
list, or shall we add him?"). The operator decides who's in their
phone book; `contacts_manage` is how main agent adds them.

For unnamed-but-routed cases (`{kind:"operator"}` —  "ask the
operator", whoever that is): pre-flight should already have verified
that `list_main` has a primary operator. If not, the build chat
adds one before re-trying the compile.

For tag-based selection ("write to all admins"), emit a small loop
in the artifact:

```js
const admins = (await rt.contacts.find({ listId: "list_main", filterTags: ["admin"] })).contacts;
for (const admin of admins) {
  await rt.notify_human({ target: { kind: "contact", id: admin.id }, ... });
}
```

Load `contacts-system` for the mental model + `contacts-manage` for
CRUD recipes when authoring or pre-flighting any messaging-heavy
flow.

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
# then save it via the skill-memory tool, e.g.:
#   save_memory({skill: "flowdown-compiler-node", kind: "fact",
#     content: "Templates dir on this install: $TEMPLATES_DIR"})
# (the skill-NOTES file lives next to SKILL.md and is read on every load)
```

Do not write from scratch — the templates encode the gotchas. Edit
the constants and the marked adapt-these blocks; leave the
boilerplate.

| Template | When |
|---|---|
| `operator-approval.mjs` | Trigger → ask the operator yes/no on a specific action → branch on outcome → done. Two invocations. |
| `customer-conversation.mjs` | Trigger → ask a customer via WhatsApp / email / etc. → mediator handles multi-turn → branch on typed result. |
| `agent-classify.mjs` | Trigger → ask an agent with a discriminated schema → branch on category. Low-confidence paths fall through to operator for tiebreaker. Covers the email-triage / email-draft-reply pattern. |
| `webhook-then-approve.mjs` | Trigger → register webhook → fire external API → suspend on webhook → ask operator → suspend → act. Three invocations, two suspend points. **One-shot, per-run** — the URL dies after one POST. **Requires `OPENCLAW_PUBLIC_URL` set on the gateway** — query `flow.runtime.capabilities` BEFORE picking this template. If `webhooks.available` is `false`, refuse the compile and tell the operator to set the env var (see `OPERATIONS.md` → Public URL configuration). |
| `webhook-triggered.mjs` | **Persistent webhook trigger.** Each inbound POST to a stable URL the operator gives an external service (GitHub, Stripe, internal microservice) starts a NEW flow run. The compiler emits a `triggerSubscription` of `eventType:"webhook.fired"` carrying the path-segment `name` and optional HMAC settings. Use when FLOW.md's `## Trigger` reads as "run when an HTTP request arrives at this URL." Same `OPENCLAW_PUBLIC_URL` capability gate as the one-shot template. |
| `batch-pipeline.mjs` | Trigger → stage items into SQLite → process N at a time, suspend on a 1-second timer, resume, repeat. Covers cron reports and multi-step pipelines. |
| `sub-flow-compose.mjs` | Trigger → call a sub-flow with input via `ask_flow`, await its typed result → branch. |
| `race-asks.mjs` | Trigger → fire two asks (operator + agent) → `await({any_of})` → branch on whichever wins. |

Read the template you pick in full before editing. The README beside
the templates lists the verbs each one exercises and the use case it
maps to.

## Templates are a shortcut, not the boundary

If the closest template still doesn't match what the flow needs, write
the artifact as ordinary Node code. The runtime verb surface (the 12
verbs in `flowdown-tools`) is the only platform-mediated surface.
Everything else — Zendesk, Stripe, GitHub, AWS, Notion, GraphQL
endpoints, arbitrary HTTP APIs — is normal language code:

- `import` a real npm package (e.g. `import { ZendeskClient } from
  "node-zendesk"`) or `fetch` directly
- Read the service's credentials from the `<NAME>_CREDENTIALS_PATH`
  shared workspace file (see Credentials below)
- Honour `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1` by stubbing the
  real client during smoke
- Call the service's API and translate to whatever the flow needs

There will never be a platform tool for every integration — that's why
templates cover the common cases and the pattern above covers the long
tail. The build chat captured a real sample event during provider
setup; use that to know the inbound shape, write the artifact, smoke
it. No probing live services from the compiler.

## External-service triggers: prefer webhooks over polling

When the flow connects to an external service (Zendesk, Stripe,
GitHub, Slack, Calendly, anything with an API), **always check
whether webhooks are available BEFORE picking a polling-shaped
template like `batch-pipeline.mjs`**. Webhooks are cheaper, lower-
latency, and don't drift behind real-time state the way a cron-poll
does.

Decision flow:

1. **Look up whether the service supports webhooks.** Most operators
   don't know. Use WebSearch / the context7 docs MCP if you don't
   already know the answer for the service. Examples that DO have
   webhooks the operator might not realise: Zendesk, Stripe, GitHub,
   GitLab, Slack, Calendly, Linear, Notion, Shopify, HubSpot, Twilio,
   Trello, Asana, Monday, Intercom, Front, Zapier-as-source.

2. **If webhooks are supported, check whether the credentials we
   already have can register one programmatically.** Most services
   expose a `/webhooks` or `/triggers` REST endpoint that the API
   token can hit. Zendesk has `/api/v2/webhooks` + `/api/v2/triggers`.
   Stripe has `/v1/webhook_endpoints`. GitHub has `/repos/:owner/:repo/hooks`.
   Test with a `dryRun: true` flag if the API supports it, or just
   read the API docs.

3. **If programmatic registration works**: surface it to the operator
   in the build chat: *"This flow can be webhook-driven instead of
   hourly polling. The Zendesk API token in your workspace credentials
   can register the webhook automatically — fire URL would be
   `${OPENCLAW_PUBLIC_URL}/webhooks/<name>`. Want me to set it up?"*
   Operator says yes → compile against `webhook-triggered.mjs`, register
   the webhook as a one-time action during compile (or include the
   registration call in the artifact's first-run path). Document in
   `compilation-notes.md`.

4. **If programmatic registration isn't possible** (the API doesn't
   expose a webhook-registration endpoint, OR the credentials we have
   don't have the scope to call it): ask the operator to set it up
   manually. Give them the URL, signing-secret env var name (if
   `webhook-triggered.mjs` uses HMAC), and the events to subscribe to.
   Surface the URL via `flow.runtime.capabilities` if it includes a
   `webhookPublicUrl` field; otherwise `${OPENCLAW_PUBLIC_URL}/webhooks/<name>`.

5. **Only fall back to polling** when (a) the service has no webhook
   support at all, OR (b) the operator explicitly chose polling for a
   reason (rate-limit avoidance on a low-frequency cron, etc.). When
   you do, document WHY in `compilation-notes.md`. Polling is a smell;
   make it visible.

6. **`OPENCLAW_PUBLIC_URL` capability gate**: any webhook path REQUIRES
   the gateway env var to be set. Query `flow.runtime.capabilities`
   BEFORE emitting a `webhook.fired` trigger subscription — if
   `webhooks.available === false`, fall back to polling OR refuse the
   compile and tell the operator to set the env var (see
   `OPERATIONS.md` → Public URL configuration).

The zendesk-draft-replies flow shipped today as hourly polling. It
should be webhook-driven — Zendesk's REST API can register webhooks
programmatically using the same `ZENDESK_API_TOKEN` already in
`<workspace>/config/credentials/zendesk.json`. A future recompile
that follows this decision flow would convert it.

## Manifest

Required: `flowName`, `flowPath`, `sourceHash`, `artifact`, `smokeTape`
(or `smokeRuns`). Optional: `triggerSubscriptions`, `bindings`.

```json
{
  "flowName": "refund-approval",
  "flowPath": "flows/refund-approval/FLOW.md",
  "sourceHash": "ecb3038f...",
  "artifact": { "command": "node", "args": ["artifact.mjs"], "cwd": "." },
  "triggerSubscriptions": [
    { "providerName": "zendesk-webhook-default", "eventType": "zendesk.ticket.created" }
  ],
  "smokeTape": [
    {
      "for":     "ask_human:step=decide_refund",
      "payload": { "outcome": "approved", "amount": 25.00 }
    }
  ],
  "bindings": {
    "credentials": [{ "envVar": "ZENDESK_CREDENTIALS_PATH", "name": "zendesk" }]
  }
}
```

For multi-branch coverage (e.g. testing the approve path AND the
decline path separately):

```json
"smokeRuns": [
  { "tape": [{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved", "amount": 25 } }] },
  { "tape": [{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "declined", "reason": "duplicate" } }] }
]
```

The platform plays each tape in turn for acceptance.

### Trigger subscription shapes

The `triggerSubscriptions` array carries one row per inbound source the flow listens to. The shape that ends up in the manifest depends on what kind of trigger the FLOW.md `## Trigger` section described.

**Channel message** (covered by the email/telegram/etc. channel reference docs):

```json
{
  "type": "event",
  "eventType": "channel.message",
  "channel": "email",
  "filter": { "accountId": "support" }
}
```

**Webhook trigger** (persistent URL that starts a new flow run on every POST). Use this when FLOW.md says "Run when GitHub pushes to my deploy branch" / "Whenever Stripe Connect sends an account.updated event" / etc. The path is `${OPENCLAW_PUBLIC_URL}/webhooks/<name>`. Pair with the `webhook-triggered.mjs` template:

```json
{
  "type": "event",
  "eventType": "webhook.fired",
  "name": "github-push",
  "filter": { "name": "github-push" },
  "signingSecretEnv": "GITHUB_WEBHOOK_SECRET",
  "signingHeader": "x-hub-signature-256",
  "signingAlgorithm": "sha256",
  "maxBytes": 1000000
}
```

The `name` is the path segment after `/webhooks/`. Two flows registering the same name both fire on each delivery; that's intentional (parallel handlers). HMAC verification at the gateway is optional — when `signingSecretEnv` is set, a request must carry a matching signature in `signingHeader` (default `x-webhook-signature`, common alternatives `x-hub-signature-256` for GitHub) computed as `${signingAlgorithm}(secret, body)`. Provider-specific signing schemes (Stripe's prefix-and-timestamp form, etc.) still need verification IN the artifact — the gateway only does plain HMAC. Without `signingSecretEnv`, the URL is path-as-secret only; safe for fully internal services, NOT for anything you'd hand to a public service.

**Capability gate**: BEFORE emitting any `eventType:"webhook.fired"` subscription, query `flow.runtime.capabilities`. If `webhooks.available === false`, refuse the compile and tell the operator to set `OPENCLAW_PUBLIC_URL` (see `OPERATIONS.md` → Public URL configuration). Without it, the trigger row gets created but the URL is unreachable so it's a silent broken state.

**Cron** + provider triggers: see the per-channel reference docs.

## Smoke tape — the compiler's responsibilities

Full smoke contract (one-process replay, env vars, `for` ↔ `smokeKey`
matching, `smokeRuns` shape) lives in `flowdown-tools`. Your
side of the contract:

- **Emit at least one tape entry per `rt.ask_*` / `rt.await` call.** A
  missing entry causes `smoke_tape_exhausted` and the build is
  rejected.
- **Attach a stable `metadata.__rt.smokeKey` to each ask / await call**
  in the artifact, and set the tape entry's `for` field to the same
  value. Pick a deterministic scheme — step name
  (`"ask_human:step=decide_refund"`), source position, hash — as long
  as the keys match on both sides.
- **Tape payloads must validate against the ask's schema.** Happy-path
  payload for the default tape; multi-branch coverage via
  `smokeRuns: [{tape:[...]}, {tape:[...]}]`.
- **Source-level `> **Smoke:**` hints in FLOW.md pin a specific
  outcome.** Otherwise pick the happy-path branch.

## Pre-flight checks before `flow_build`

**These are mandatory.** The smoke gate alone is not enough — smoke
uses fixtures and short-circuit helpers that bypass the real runtime
path. Two real-world failures on mai (2026-05-16, runs
`00mp8anxfg0c26d80a0bcc46c6` and `00mp8niwdfd4d128e49ad442b8`,
zendesk-draft-replies) BOTH passed acceptance smoke and BOTH crashed
on first live execution because the worker didn't pre-flight the
artifact against the host it would actually run on.

The class of bug: smoke says "the artifact starts, branches correctly,
ends cleanly with fixture inputs" — production says "the artifact
spawns a binary that doesn't exist / reads env vars that aren't set
/ shells out to a host-specific path". Build acceptance must prove
the artifact's real runtime dependencies resolve on the target host,
not just that the happy-path branches reach `rt.result`.

Run every check below BEFORE calling `flow_build`. Any failure stops
the build: return the gap to the build chat in plain English with the
specific missing dependency and which step/script needs it.

### Check 1 — Static helper-script scan (use `flowdown_scan_scripts`)

Call the **`flowdown_scan_scripts`** tool with the flow path. It
walks the sibling `scripts/` directory (and any other dirs you pass
in `extraScriptDirs`), reads each `.sh`/`.py`/`.js`/`.mjs`/`.ts`
file, and returns structured findings for these patterns:

| Pattern | Severity | Why |
|---|---|---|
| Hardcoded user-home paths: `/home/<user>/`, `/Users/<user>/`, `/root/`, `/var/lib/<service>/` | error | Baked in from another host (e.g. `/home/node/` from a container, `/home/operator/` from mai). Scripts must use `$HOME` or resolve at runtime. |
| External-skill references: `~/.openclaw/skills/<name>/...`, `$HOME/.openclaw/skills/<name>/...` | error | Hidden dependency on a workspace-installed skill. Either install `<name>` on the deploy host OR rewrite the script to call the underlying API directly. The finding identifies which skill. |
| Bare binary calls from the blocklist (`zd`, etc.) | error | Binary not on default PATH; ships with a workspace-installed skill. Same fix as above. |
| Hardcoded absolute paths under `/opt/...` or `/usr/local/...` | warning | May not exist on every deploy host. Probe with `command -v` or rely on PATH. |

Call shape:
```jsonc
flowdown_scan_scripts({
  flowPath: "/abs/path/to/flows/<flow-name>/FLOW.md",   // or the dir
  extraScriptDirs: []                                    // optional
})
```

Returns `{ scriptsScanned, errorCount, warningCount, passed, findings }`.
If `passed === false` (any error-severity finding), the build is
blocked. Report each finding's `script:line` + `kind` + `suggestion`
to the build chat with concrete fix-up options. Warning-only
findings don't block but should be surfaced.

Why a tool, not LLM regex: deterministic, faster, doesn't burn LLM
tokens on text scanning, can't be skipped by accident. The worker's
job is to interpret the findings and decide on rewrites, not to re-
discover the patterns from scratch. Add new patterns by editing
`plugin/src/tools/flowdown-scan-scripts.ts` rather than each
worker's skill.

The real failure that triggered this rule: `fetch-candidates.sh`
called `/home/node/.openclaw/skills/zendesk/scripts/zd`. The tool
would have returned two findings (`hardcoded_user_home` AND
`external_skill_ref`) before the build accepted. Run history is in
`engram/inbox/2026-05-16-compile-preflight-and-logging-contract.md`.

### Check 2 — Credential file existence

For every credential the artifact will read (whether via
`manifest.bindings.credentials` or via direct `process.env.<NAME>`
references in the artifact / helper scripts), verify the file exists
at `<workspace>/config/credentials/<service>.json` on the target host.

Rule of thumb: grep the artifact + helpers for `process.env.<X>_TOKEN`,
`process.env.<X>_API_KEY`, `process.env.<X>_PASSWORD`,
`process.env.<X>_SECRET`, `process.env.<X>_CREDENTIALS_PATH` — and
the shell-script equivalents `${<X>_TOKEN}`, etc. Each one resolves
to a credential file that must exist before the build is accepted.

If a credential is missing, **stop and return to the build chat with
the service name**. The build chat collects from the operator via
`user_prompt secret` and writes the credential file; the worker
never collects secrets itself. (This rule already existed for
artifact-time failures; pre-flight just moves it earlier.)

The real failure that triggered this rule: after the path bug above
was healed, the rewritten helpers read `ZENDESK_SUBDOMAIN`,
`ZENDESK_EMAIL`, `ZENDESK_API_TOKEN` from `process.env`. Those env
vars weren't set on mai because the manifest didn't declare them in
`bindings.credentials` and the artifact didn't load them from a
credential file. Same flow, second crash, same class of bug.

### Check 3 — Env-var → credential-file wiring

For every `<NAME>_CREDENTIALS_PATH` env var the artifact relies on,
verify the artifact loads the values correctly. The pattern from the
Credentials section:

```js
const creds = JSON.parse(readFileSync(process.env.ZENDESK_CREDENTIALS_PATH, "utf8"));
// then either set them on the helper's child env, or pass via stdin
```

If a `RUN HELPER` helper reads bare `process.env.ZENDESK_TOKEN`
directly (not via a credentials file the artifact loads first), the
artifact MUST inject those env vars when it spawns the script:

```js
const child = spawn(scriptPath, args, {
  env: {
    ...process.env,
    ZENDESK_SUBDOMAIN: creds.subdomain,
    ZENDESK_EMAIL: creds.email,
    ZENDESK_API_TOKEN: creds.token,
  },
});
```

Missing this wiring is the same shape of bug as Check 2: the helper
crashes the first time it runs in production with "missing env
variable". Pre-flight: every env var the helper reads must trace
back to a credential file the artifact loads + injects.

### Check 4 — Real-helper dry-run (FLOWDOWN_DRY_RUN=1)

The smoke tape uses `smokeHelper()` fixtures that bypass real script
execution. That hides Checks 1-3. To close the gap, BEFORE
`flow_build`, spawn each `**RUN HELPER**` helper with
`FLOWDOWN_DRY_RUN=1` set. Helper scripts honour this by:

1. Validating all required env vars are present (without exiting on
   error — instead, output `{"ok": true, "dryRun": true, "checks": [...]}`)
2. Probing all binaries they will spawn (`command -v <bin>` checks)
3. Probing all paths they will read or write
4. NOT making any external API calls, file writes, or destructive
   actions
5. Returning a structured report of what would have happened

If `FLOWDOWN_DRY_RUN=1 ./script.sh` returns `{ok: false}` or exits
non-zero, the build fails. If the script doesn't honour
`FLOWDOWN_DRY_RUN` yet, the worker MUST add the dry-run branch to
the script before accepting.

This is the strongest of the four checks because it actually
exercises the real script with real environment instead of a
fixture. It's also the most invasive — it requires every helper to
have a dry-run branch. For new flows the worker authors, add it
from day one. For migrated flows, add it as part of the migration.

### What to do when a check fails

Same rule as missing contacts / credentials: **stop and return to
the build chat in plain English**. Don't try to silently fix it from
the worker. Examples:

- *"Pre-flight check 1: `fetch-candidates.sh` line 30 calls
  `/home/node/.openclaw/skills/zendesk/scripts/zd` which won't
  resolve on this host. The path looks like it was copied from a
  container. Rewriting the script to use the Zendesk REST API
  directly, OK?"*
- *"Pre-flight check 2: artifact reads `process.env.ZENDESK_API_TOKEN`
  but `<workspace>/config/credentials/zendesk.json` doesn't exist.
  Need the operator's Zendesk API token before I can accept this
  build."*
- *"Pre-flight check 4: dry-run of `post-draft-note.sh` reports
  missing `jq` binary on the target host. Either install jq or
  rewrite the helper in Node."*

## Logging contract — artifacts must be observable

Every artifact you emit MUST log densely. A successful happy-path run
that produces zero log lines between `artifact_started` and
`rt.result` is broken on its own merits — the operator can't diagnose
anything without re-running with extra prints. Per the failures
captured in [Pre-flight checks](#pre-flight-checks-before-flow_build),
both runs produced exactly one `runtime_log` entry (the crash) before
exit. That's a logging failure as much as a pre-flight failure.

### Required log points

The runtime gives you `rt.debug(msg, data)`, `rt.info(msg, data)`,
`rt.warn(msg, data)`, `rt.error(msg, data)`, plus `rt.status()` for
operator-visible step status, `rt.progress()` for batch progress, and
`rt.event()` for structured events. Every artifact MUST emit:

| Point | Level | What goes in `data` |
|---|---|---|
| Trigger entry | `info` | Kind of event, key fields (sender, channel, subject, webhook name, cron tick), run id is auto-attached |
| Config loaded | `debug` | Which override sources merged (defaults vs `bindings.json` vs run input.config) — useful when operator-edited bindings cause unexpected behaviour |
| Pre-flight checks (in-artifact) | `info` per check, `error` on fail | Each pre-flight gate the artifact does itself: contact exists, credential file present, threshold valid, sample event shape matches expected |
| Each `**IF**` branch entry | `debug` | Which branch fired and the condition value |
| Before every `rt.ask_*` / `rt.await` | `info` | Who's being asked (target kind + id), smoke key, schema name, timeout — so a hang is immediately diagnosable |
| Resume entry | `info` | Which `__rt.step` resumed, which event type matched, branch chosen |
| Before every external side effect | `info` | Service, action, idempotency key (Stripe charge, IMAP append, SMTP send, webhook POST, file write outside app-data-dir) |
| After every external side effect | `info` (success) or `error` (failure) | Result reference (charge id, message id, status code) |
| Degraded paths | `warn` | Timeouts, retries, low-confidence escalations, fallbacks fired |
| Hard failure | `error` | `{ caughtFrom, inputContext, attemptedTarget }` — enough to reconstruct the failure |
| Final `rt.result` | `info` | Outcome category + counts (items processed, branches taken, side-effects fired) |

### Helper-script logging

`**RUN HELPER**` helpers can't call `rt.log` directly (they're
separate processes). Two routes:

1. **Capture stderr/stdout into `rt.log`.** When the artifact spawns
   a helper, pipe its stderr line-by-line into `rt.info` (or `warn`
   if the line is tagged `[warn]` / `[error]`). Helpers `echo >&2
   "[info] step=fetch_candidates cutoff=$cutoff query=$query"` and
   the artifact relays.

2. **Structured JSON over stderr.** Helpers emit
   `echo >&2 '{"level":"info","message":"fetched 4 candidates","data":{"cutoff":"..."}}'`
   and the artifact parses each line and calls `rt.log(parsed.level,
   parsed.message, parsed.data)`.

Pick one per flow; document it in `compilation-notes.md`.

### Operator-tunable log level

Expose `defaultConfig.logLevel` (default `"info"`) so the operator
can crank up to `"debug"` for a noisy run without recompiling. The
runtime doesn't gate by level itself — your artifact reads
`config.logLevel` and skips `rt.debug` calls when level is `"info"`
or above. Pattern:

```js
const SHOULD_DEBUG = ["debug"].includes(config.logLevel);
if (SHOULD_DEBUG) await rt.debug("classified as support", { item, confidence });
```

For batch flows with high per-iteration log volume (`batch-pipeline.mjs`),
add a `logEvery` config knob: log first + last + every Nth item by
default, but log every iteration when level is `debug`. Always log
warns and errors regardless of level.

## Worker-context anti-patterns that have actually bitten

These came out of a real worker session compiling a v4 flow on mai
(2026-05-15, session log in
`engram/inbox/2026-05-15-phase9-live-e2e-on-mai.md`). The compile
finished but the worker burned ~12 minutes going down rabbit holes.
Skip these.

### Building a compiled flow — call the `flow_build` tool

The worker calls `flow_build` directly. It's a plugin tool wired into
the v4 runtime allowlist, so it's there by default with no env-var
setup, no WebSocket dance, no sqlite3 hackery. Body shape matches the
underlying `flow.build` RPC; the tool just wraps it.

**`flow_build` is force-loaded for the flowdown-compiler agent — but
if it isn't in your tool catalog yet, run
`tools_load({names: ["flow_build"]})` first to attach the schema.
Don't fall back to `exec curl /tools/invoke`; that's the slow path
the tool exists to replace.**

```jsonc
flow_build({
  workspaceId: "<workspace-uuid>",
  flowName: "<flow-name>",
  flowPath: "/abs/path/to/flows/<flow-name>/FLOW.md",   // ABSOLUTE — see below
  artifact: { command: "node", args: ["artifact.mjs"], cwd: "/abs/path/to/flow-dir" },
  smokeTape: [
    { for: "ask_human:step=<step-name>", payload: { /* matches the ask's schema */ } },
    // ... one entry per ask_*/await call in the artifact
  ],
  bindings: { credentials: [] },          // optional
  sourceText: "<FLOW.md content>",        // optional, audit-only
  triggerSubscriptions: [ /* ... */ ],    // optional, registered atomically on accept
})
```

Returns `{ build, acceptance, triggers }` — `build.id` is the
accepted build id, `acceptance.status === "passed"` means smoke ran
clean, `triggers.registered` is the count of subscriptions wired up.

**Always pass an absolute `flowPath`.** Relative paths cause empty
trigger registration because the gateway can't re-read the source
during trigger setup. Observed regression: relative path → zero
triggers, manual rebuild with absolute path → triggers register.

**Always pass `workspaceId` set to the workspace where the FLOW.md
actually lives** — the UUID, not a slug, and not omitted. Without it,
`resolveWorkspaceId` falls through to the system-default workspace
("Default", a different UUID from "main"); the build registers
under that workspace; the flow listing finds the FLOW.md under the
correct workspace, sees no build with the matching `workspaceId`,
and falls back to the prose-inferred trigger declaration (typed as
`"webhook"` instead of `"event"`, missing the manifest-side filter).
Net result: the trigger row exists in `flow_trigger_state` but the
ingress lookup misses it and inbound POSTs return 404. Caught
2026-05-15 during the test-webhook-analyse compile. The compile
session always knows the operator's workspace UUID via the chat
context — pass it explicitly.

**Anti-patterns that have actually bitten** (don't do these — the
tool exists precisely to avoid them):

- **Hand-rolling a WebSocket gateway client** at `/tmp/easy-rpc.mjs`
  or `/tmp/gateway-rpc.mjs` to call `flow.build` directly. Worker
  subagents don't have device pairing; every attempt fails with
  `origin not allowed` / `Tool not available` / `pairing required`.
  Three sessions on 2026-05-15 (7b8a567f, be66db1e, c34e96d7)
  reinvented this and burned 5–12 min each before falling back to
  something that worked.

- **`flowdown rpc flow.build`** — the CLI's auto-discovery of
  `EASY_GATEWAY_URL` + `OPENCLAW_GATEWAY_TOKEN` doesn't fire from
  worker context. Even after manually setting both, the call fails
  for unrelated handshake reasons. Use `flow_build` directly.

- **`tools/invoke` HTTP for `flow_runs_start` + `sqlite3` write into
  `flow_builds`** — bypasses validation, smoke gate, and trigger
  registration. The build row appears but it's not actually a
  smoke-validated build.

### Artifact imports MUST be bare specifiers — symlink the runtime dir

Generated `artifact.mjs` files import the SDK + helpers via bare
specifiers:

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact, setStep, smokeOverrideTarget }
  from "flowdown-runtime/helpers";
```

The `flowdown-runtime` package isn't installed via npm — the runtime
ships with the platform under `~/.openclaw/extensions/team-orchestration/flowdown/runtime/js/`.
That directory carries its own `package.json` with an `exports` map
(`.` → `flowdown-runtime.mjs`, `./helpers` → `helpers.mjs`), so a
plain symlink into the flow's `node_modules` is enough to make the
bare imports resolve:

```bash
FLOW_DIR=/home/operator/.openclaw/workspaces/main/flows/<name>
RUNTIME_DIR=/home/operator/.openclaw/extensions/team-orchestration/flowdown/runtime/js
mkdir -p "$FLOW_DIR/node_modules"
ln -snf "$RUNTIME_DIR" "$FLOW_DIR/node_modules/flowdown-runtime"
```

Verify by running `node --input-type=module -e "import('flowdown-runtime')"`
from `$FLOW_DIR` — should resolve without error.

**Do NOT fall back to absolute filesystem paths** like
`/home/.../flowdown-runtime.mjs` in the import statement — that
breaks portability and ties the build to one machine.

**Do NOT hand-craft a wrapper `node_modules/flowdown-runtime/`
directory with its own package.json + symlinked .mjs files.** The
runtime's own package.json + a single dir-symlink is all you need.
If a previous worker created such a wrapper, delete it before
re-symlinking:

```bash
rm -rf "$FLOW_DIR/node_modules/flowdown-runtime"
ln -snf "$RUNTIME_DIR" "$FLOW_DIR/node_modules/flowdown-runtime"
```

### Use `smokeOverrideTarget` for smoke branching, don't invent your own

If your artifact needs different behaviour under
`FLOWDOWN_ACCEPTANCE_SMOKE=1`, use `smokeOverrideTarget(rt,
productionTarget)` from `flowdown-runtime/helpers`. It returns the
production target unless `input.mediatorSessionKey` is set, in which
case it pins to that synthetic session — which is exactly what the
smoke tape replay relies on.

**Don't** invent `isSmoke()` env checks + `smokeClassification()`
shortcuts that bypass the ask altogether. Two problems with the
shortcut path:
- The smoke tape entry never gets matched (the helper uses tape
  replay; your env-check skips it entirely).
- Your artifact ends up with two parallel paths (smoke shortcut +
  production await→resume) that have to be kept in sync forever.

### Don't probe the orchestration DB schema by guessing column names

Two tables that look obvious but aren't:
- **`flow_run_events` does NOT exist.** The events table for a flow
  run is `flow_events` (column `runId`, not `flow_run_id`).
- **`flow_trigger_state` exists but DOES NOT have a `type` column.**
  It stores state fields (`id`, `workspaceId`, `flowName`,
  `flowPath`, `state`, `declaration`, `registeredAt`, `fireCount`,
  `lastError`). The full trigger declaration is in `declaration`
  (JSON), not in a `type` column.

Each `flow_*` table uses a different key column for "this run":

| Table | Key column for the run |
|---|---|
| `flow_runs` | `id` |
| `flow_events` | `runId` |
| `flow_run_state` | `runId` |
| `flow_run_waits` | `runId` |
| `pending_asks` | `ownerRunId` |
| `flow_builds` | `id` (build id, NOT a run id) |

A generic "WHERE runId OR id OR ownerRunId" query across multiple
tables fails on whichever table doesn't have the column. Run
`.schema <table>` for each table you intend to query before writing
the SQL. Two worker sessions (2026-05-15) burned time on
`no such column` errors from this pattern.

### Don't `find | xargs grep` over `dist/` or binary assets

Searching the team-orchestration extension dir or any bundled-JS
location for an answer (`flow.build` definitions, etc.) hits
minified output + binary assets (TTF fonts, PNGs). The grep dumps
binary noise into the trace. Restrict to source dirs:

```bash
find ~/.openclaw/extensions/team-orchestration/skills -name "*.md" -print | xargs grep -l ...
find plugin/src -name "*.ts" -print | xargs grep -l ...
```

### Heredoc + content with backticks blows up bash

Writing artifact.mjs via:

```bash
cat > artifact.mjs <<EOF
... `bindings.json` ...
EOF
```

…will command-substitute `bindings.json` before the file gets written.
Use single-quoted EOF:

```bash
cat > artifact.mjs <<'EOF'
... `bindings.json` ...
EOF
```

…or generate via Python:

```bash
python3 -c "from pathlib import Path; Path('artifact.mjs').write_text('''...''')"
```

## Use the shared helpers — don't copy-paste

Common artifact patterns live in `flowdown-runtime/helpers`. Use them.
Don't reimplement `loadFlowConfig`, smoke-override targets, `__rt.step`
reads/writes, or the `main().catch(...)` shutdown block — the helpers
ARE the canonical implementations. A bug fixed in a helper fixes
every flow at once; a bug copy-pasted across 7 templates has to be
patched 7 times.

```js
import { FlowdownRuntime } from "flowdown-runtime";
import {
  currentStep,        // read __rt.step
  interpolate,        // {placeholder} substitution in goal/greeting templates
  loadFlowConfig,     // read FLOWDOWN_FLOW_CONFIG_PATH + merge over defaults
  runArtifact,        // bottom-of-file shutdown handler — call with main
  setStep,            // write __rt.step
  smokeOverrideTarget,// production target unless input.mediatorSessionKey is set
} from "flowdown-runtime/helpers";
```

See `flowdown/runtime/js/helpers.mjs` for the source +
`tests/unit/helpers.test.ts` for the contract. Six helpers cover all
the boilerplate the v4 templates used to duplicate. If you find yourself
writing one of those patterns from scratch in a new template or compiled
flow, reach for the helper instead.

## Configurability — anything that can be a config, IS a config

Operators must be able to change runtime behaviour without going back
through compile. Hard-coded business values (timeouts, recipient
names, prompt wording, urgency level, API URLs, thresholds) in the
artifact body are a smell — they should all live in `defaultConfig`
and be editable post-compile via `/manage/flows → Configs`.

The runtime resolves the path automatically (see `flowdown-tools`):

  - `<flow-source-dir>/bindings.json` (production)
  - `<flow-source-dir>/bindings.smoke.json` (smoke / test, auto-
    selected under `FLOWDOWN_ACCEPTANCE_SMOKE=1` or
    `FLOWDOWN_TEST_MODE=1`)

…and exposes the absolute path via `FLOWDOWN_FLOW_CONFIG_PATH`. The
template's `loadConfig()` helper reads that file and merges it over
`defaultConfig`. Operator edits take effect on the next run, no
recompile.

### What goes in `defaultConfig`

Everything except secrets. The rule of thumb: if it's a value the
operator might ever want to change without rebuilding, it's config.

- All timeouts (idle, hard, agent, webhook, batch interval)
- All URLs (API base, callback formats, third-party endpoints)
- All numeric thresholds (confidence cutoff, batch size, retry count,
  max items per run, message length cap)
- All recipient identifiers (account names, agent names, mediator
  name, channel name, named contact ids)
- All prose the operator/customer sees (goal, greeting, prompt,
  notification message, status messages, signoffs, signature
  blocks, error-path explanations)
- All category / enum lists (classifier categories, urgency levels
  for routing, action codes)
- All flag values (auto-reply toggles, escalation thresholds,
  draft-only-for-external-senders, useAgent toggles)
- All path-style identifiers (sub-flow names, providerName,
  eventType filter values, smoke fixtures)

### What stays in code (not config)

- Schema STRUCTURE — `oneOf`, `required`, `type: "object"`. The
  compiler's contract with the mediator. Enum VALUES inside a schema
  may still be config-driven if the operator can reasonably extend
  them.
- Control flow — `if/else`, `switch`, the resume dispatch.
- State-machine step names (`__rt.step` values) — internal
  bookkeeping the runtime sees on resume.
- File paths derived from env vars (`FLOWDOWN_APP_DATA_DIR`,
  `<NAME>_CREDENTIALS_PATH`).

### Secrets do NOT go in `defaultConfig` or `bindings.json`

`bindings.json` is editable in the UI by anyone with workspace
access. API keys, passwords, OAuth tokens, webhook signing secrets
all stay in `<workspace>/config/credentials/<service>.json` (the
existing pattern, see Credentials below). Config can refer to a
service by name (`stripeCredentialsEnvVar: "STRIPE_CREDENTIALS_PATH"`
or just leave the env var name hardcoded in the artifact) but never
inlines the secret itself.

### Files the compiler emits

For every flow, the compiler writes:

- `artifact.mjs` — the program
- `manifest.json` — with `smokeTape` / `smokeRuns`
- `bindings.json` — production defaults (operator-tunable; the UI
  loads/saves this file)
- `bindings.smoke.json` — smoke-friendly overrides (short timeouts,
  `mediatorSessionKey` pinned to a known test session, fake
  recipient addresses, SMOKE-safe URLs)
- `bindings.schema.json` — JSON Schema describing every config key
  with its type, range, one-of options, default, and `description`
  (the UI editor uses this to validate operator edits and render
  typed form fields)
- `compilation-notes.md` — what was decided this time so the next
  compile reuses it

If `bindings.json` already exists from a prior compile, reconcile:
preserve operator-edited values that are still meaningful in the new
defaultConfig schema; drop keys that no longer exist (warn the
build chat); add new keys with their new defaults.

## Skills referenced from the flow — pass them through to the bound LLM

If the source FLOW.md uses `**RUN SKILL:** \`<name>\`` inside a step
(typically a step that also issues `ask_agent` or `ask_human` with a
session-bound mediator), do this in the artifact:

1. **Populate `defaultConfig.skills`** with the array of skill names
   referenced from that step. Two reasons it's config not a code
   constant: the operator can add/remove skills from
   `/manage/flows → Configs` without a recompile, and skill renames
   don't require touching artifact code.

2. **Prepend a `skillPreamble` to the prompt / goal** passed to
   `ask_agent` / `ask_human`. The pattern (verbatim from the
   `agent-classify.mjs` and `customer-conversation.mjs` templates):

   ```js
   const skillPreamble = (config.skills?.length ?? 0) > 0
     ? "Before answering, load these skills BY NAME via `skills_load` " +
       "and follow their guidance — do not improvise from the skill " +
       "name alone:\n" +
       config.skills.map((s) => `  - ${s}`).join("\n") +
       "\n\n"
     : "";
   ```

3. **Do NOT inline the skill body into the prompt.** The whole point
   is that the skill lives in `<workspace>/skills/<name>/SKILL.md` (or
   the plugin skill catalogue) and the LLM loads the current version on
   every run. Templating the body in at compile time defeats the "edit
   skill, no recompile" property and bloats every prompt.

4. **Trust the linter.** R2 (when implemented) and C2 verify that every
   `RUN SKILL` target is declared and present in the catalogue before
   the compile is allowed. If you're here at compile time, the skill
   exists; don't second-guess it from the worker.

5. **No new runtime verb.** The "load this skill" instruction lives in
   the LLM-visible prompt, not in the runtime SDK. The bound LLM owns
   `skills_load` from its own tool catalogue — see `nano-skill-loading`
   and `universal-skills-manager`.

## Credentials

Live at `<workspace>/config/credentials/<service>.json` as plain JSON.
Declare what the artifact needs in `manifest.bindings.credentials`. The
runtime sets `<NAME>_CREDENTIALS_PATH`; the artifact does
`fs.readFileSync` and parses.

```js
const creds = JSON.parse(readFileSync(process.env.ZENDESK_CREDENTIALS_PATH, "utf8"));
// creds.subdomain, creds.email, creds.token  -- whatever the operator wrote
```

If a credential file is missing, stop and tell the build chat — the
chat collects from the operator via `user_prompt secret`. Don't collect
secrets from inside the worker.

### Common service / credential names

These are the names the rest of the stack already uses. Reuse them so
the build chat and provider artifacts find the same files:

| Service                                  | Credentials file                              | Env var                                    |
|------------------------------------------|-----------------------------------------------|--------------------------------------------|
| Telegram bot                             | `telegram.json` (`{ botToken }`)              | `TELEGRAM_CREDENTIALS_PATH`                |
| IMAP mailbox (Gmail, Fastmail, ...)      | `imap.json` (`{ host, port, secure, user, pass }`) | `IMAP_CREDENTIALS_PATH`                |
| SMTP outbound (direct from artifact)     | `smtp.json` (`{ host, port, secure, user, pass, from }`) | `SMTP_CREDENTIALS_PATH`            |
| Zendesk / Stripe / GitHub / Notion / ... | `<service>.json` whatever shape the operator filled in | `<SERVICE>_CREDENTIALS_PATH`        |

For email specifically: inbound monitoring (channel.message events)
flows through the email channel plugin; direct outbound from the
artifact (IMAP APPEND-to-Drafts, raw SMTP) uses the credential files
above. Operator-bound outbound goes through `rt.notify_human` /
`rt.ask_human` — those resolve the channel via the contacts directory
and don't need credential files in the artifact.

## Per-channel reference docs

When the operator's flow targets a specific channel, read the matching
reference doc before writing the artifact — it documents the message
envelope shape, available trigger filters, outbound options, gotchas,
and a known-good manifest skeleton for that channel.

| Channel  | Doc                                  |
|----------|--------------------------------------|
| Email    | `references/channels/email.md`       |

(More channel docs land here as they're documented. If the operator's
flow targets a channel not listed, fall back to the template that most
closely matches and the per-channel notes in
`references/templates/<template>.mjs`.)

## What the artifact must honour

`flowdown-tools` § "How a v4 artifact actually runs" describes the
trigger/resume/final invocation model and exit-code semantics —
read it once. The shape of `main()` you'll write:

```js
import { FlowdownRuntime } from "flowdown-runtime";
import { runArtifact, currentStep, setStep } from "flowdown-runtime/helpers";

async function main() {
  const rt = FlowdownRuntime.fromEnv();

  if (rt.reason === "trigger") return handleTrigger(rt);

  // reason === "resume"
  const step = await currentStep(rt);
  switch (step) {
    case STEP.AWAITING_DECISION:
      return handleDecision(rt, rt.resumeEvent.event);
    default:
      return rt.result({ data: { ok: false, error: "unknown_resume_step", step } });
  }
}

runArtifact(main);
```

`rt.reason` reads `EASY_INVOCATION_REASON`; `rt.input` parses
`EASY_FLOW_INPUT_JSON`; `rt.resumeEvent` parses
`EASY_RESUME_EVENT_JSON` (null on trigger).

### Smoke guards on YOUR direct calls

`rt.notify_*` and mediator-bound `rt.ask_*` paths already dry-run
under `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`. Your direct npm
calls (Stripe, IMAP, raw `fetch`, file writes outside
`FLOWDOWN_APP_DATA_DIR`) are NOT covered — guard them yourself:

```javascript
const SMOKE = process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
if (!SMOKE) await stripe.charges.create({ ... });
```

### Long loops INSIDE one invocation

For batch work that genuinely belongs in one process invocation (no
ask, no suspension), use `rt.heartbeat` periodically and honour
`stopRequested === true`. Use `rt.progress` for visible progress and
`rt.status` at phase boundaries.

For batch work that should yield between items (better
crash-resumability + lets the platform schedule other work), suspend
on a self-rearming timer:

```javascript
return rt.await({ match: { kind: "timer", at: nowPlusMs(1000) } });
```

The artifact resumes on the next tick, processes the next chunk,
either suspends again or finishes. `batch-pipeline.mjs` is the
reference.

## Gotchas this system has actually hit

These are the failures that burn retry budget if you forget them. The
templates implement them all; check yours has them after editing. The
list comes from the first real-world deploy on mai
(`engram/inbox/2026-05-14-runtime-v4-real-world-mai.md`) + the
2026-05-15 phase 9 sessions.

### Things every artifact must do

1. **Three-branch resume dispatch.** Every `ask_*` produces exactly
   one of `ask.completed | ask.timeout | ask.failed`. The artifact
   MUST handle all three. Emitting only the happy path means timeouts
   and validation failures crash the run instead of degrading
   cleanly.

2. **`target: {kind: "operator"}` in production.** The runtime
   resolves it via the contacts directory + urgency to pick the right
   channel. Hard-coded sessionKeys in production are smoke-test
   affordances only. If a compiled flow ever uses `kind: "session"`
   without the smoke-override pattern below, that's a smell.

3. **Pass `greeting:` on every `ask_human`.** The runtime sends the
   greeting on the resolved channel BEFORE suspending so the operator
   gets pinged on Telegram / email / etc. instead of waiting silently.
   Suppressed for `target.kind:"session"` (the bound LLM sees
   PENDING_FLOW_ASKS on its next turn naturally). Default to a
   sensible greeting derived from the goal:
   ```js
   greeting: `Quick approval needed — ${summary}.`
   ```

4. **`ask_human({target:{kind:"operator"}})` REQUIRES the smoke
   override AND a smoke input mediatorSessionKey.** Without both,
   smoke can't resolve the operator destination — the ask returns
   without a `correlationId`, and the next `rt.await({match:{kind:
   "correlation", id: undefined}})` fails with `match.id is required`.
   This is the most-bitten smoke failure (3 of 4 r12 smoke runs).

   Two changes the artifact MUST make together:

   **(a)** Wrap the target with `smokeOverrideTarget` from helpers:
   ```js
   import { smokeOverrideTarget } from "flowdown-runtime/helpers";
   const target = smokeOverrideTarget(rt, { kind: "operator" });
   const ask = await rt.ask_human({ target, goal, schema, greeting });
   ```

   **(b)** The smoke tape's run input MUST include
   `mediatorSessionKey`. In `manifest.smokeTape` (or each
   `smokeRuns[].tape`), set the run-level `input` (NOT the per-tape
   payload):
   ```jsonc
   {
     "smokeRuns": [{
       "input": { "mediatorSessionKey": "smoke:<flow-name>" },
       "tape": [
         { "for": "ask_human:step=decide", "payload": { "outcome": "approved" } }
       ]
     }]
   }
   ```

   Without **(b)**, `smokeOverrideTarget` falls through to
   `{kind:"operator"}` and smoke tries to resolve a real channel —
   which fails with no contacts directory entry.

5. **Schemas are mandatory on `ask_*`.** The mediator validates
   payloads against the schema before publishing `ask.completed`.
   Free-text answers use `{type: "string"}`; multi-outcome answers
   use `oneOf` discriminated by a `const` outcome field. Derive the
   schema from the FLOW.md outcome clauses — every variant the source
   mentions MUST appear in the schema.

6. **Checkpoint `__rt.step` before suspending.** `__rt.*` is the
   compiler's private state-machine namespace; the runtime no longer
   blocks artifact-side writes there. The resume handler reads
   `__rt.step` to dispatch to the right branch — if you don't write
   it before `rt.await`, the resume lands in the default case and
   the run looks broken.

7. **Keep action paths idempotent.** At-least-once delivery means the
   artifact can be re-spawned for the same resume event. Action paths
   (issue the refund, send the email, mark fulfilled) must be safe
   to replay — guard with state checks or external dedup keys.

### Things you'll be tempted to do but shouldn't

8. **Guard `rt.notify_human` against smoke even though the docs say
   it auto-dryruns.** Auto-dryrun works when the runtime can
   resolve the target. For `target.kind:"operator"` in a smoke
   workspace with no contacts directory entry, `notify_human`
   still returns an error and your trigger handler crashes before
   reaching `ask_human`. Always guard:
   ```js
   const SMOKE = process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
              || process.env.FLOWDOWN_TEST_MODE === "1"
              || process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";
   if (!SMOKE) {
     await rt.notify_human({ target: { kind: "operator" }, message, urgency });
   } else {
     await rt.log("info", "skipped notify_human in smoke", { target: "operator" });
   }
   ```

9. **`rt.ask_agent` is currently broken and will hang the run.** The
   plugin's runtime-side bridge calls `flow.runtime.callAgent` via
   `api.invokeGatewayMethod` / `api.callGatewayMethod`, but those
   helpers are not exposed on the OpenClaw plugin api in the current
   build. Result: every `rt.ask_agent` call returns a `correlationId`,
   then the actual agent dispatch fails with `system_error` ("gateway
   internal dispatch not available; cannot reach
   flow.runtime.callAgent"); the publish-ask.failed event isn't
   matched against the wait, so the run suspends forever. Real failure
   on 2026-05-15 (qa-test-email-reply, run `00mp6t2kju7…`).

   Until the gateway gap is closed, **do not use `rt.ask_agent`** for
   LLM work inside an artifact. Workarounds:
   - For deterministic/templated replies: write the reply directly in
     the artifact, no ask needed.
   - For genuine open-ended LLM judgement: route the ask through a
     `kind: "session"` `ask_human` to a session that already has an
     LLM bound (operator main session via Pattern A; a fresh mediator
     subagent via Pattern B/C). The mediator binding will produce the
     reply.

   Re-evaluate this gotcha when the gateway exposes
   `api.invokeGatewayMethod` (track in
   `plugin/src/runtime-v4/asks.ts:208` — the throw site).

9. **Don't `tools_load` from artifacts.** That's an LLM-only
   affordance and risks the auto-bump deadlock (real bug from the
   2026-05-14 mai deploy: 100+ yield loops). Artifacts that need tool
   execution use `flow.runtime.tools.call` directly via the CLI / RPC
   surface.

9. **Don't pass `value: undefined` to `rt.state.set`.** The gateway
   validator throws "value is required" because `JSON.stringify`
   drops the field. Pass `null` for explicitly-empty state, or skip
   the call.

10. **Don't poll. Use `rt.await` with a timer matcher.** "Wait 5
    minutes then check" is
    `rt.await({match: {kind:"timer", at: nowPlusMs(5*60_000)}, timeoutMs: ...})`,
    not a `setTimeout` loop. The dispatcher's sweep handles it.

## Configuration & durable state

Mini-apps accept JSON config without recompiling. Merge order: artifact
defaults, `FLOWDOWN_FLOW_CONFIG_JSON`, `FLOWDOWN_FLOW_CONFIG_PATH`,
`EASY_FLOW_INPUT_JSON.config`. Validate the merged config before doing
work.

Two state stores, different scopes:

- **`rt.state.*`** — per-run K/V. Lives for the run's lifetime, gone
  after `rt.result`. This is where the artifact's exit-and-resume
  cursor lives (`__rt.step`, `__rt.attempt`, plus any per-run business
  data the resume handler needs to read).
- **SQLite under `FLOWDOWN_APP_DATA_DIR`** — app-owned cross-run state
  (queue cursors, processed source ids, retry history, idempotency
  keys for actions that span runs). `batch-pipeline.mjs` uses this for
  the queue-cursor pattern. Don't write to Easy's own database.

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

## Provider compiles

Same rules with these differences:

- Read `PROVIDER.md` and `provider-notes.md`
- Write `provider.mjs` only if the kind needs one (`webhook`, `poller`,
  `imap`, `listener`; `cron` and most `channel-message` don't)
- Manifest has no `triggerSubscriptions`; add a `providerEventTypes`
  array of what the provider may emit
- Emit via `flowdown rpc flow.events.emit --json '{...}'`, not
  `rt.result`
- Provider artifacts don't suspend on operator input — they don't use
  the v4 ask/await loop. They run, emit events, exit. The dispatcher
  handles delivery to subscribed flows.
- Provider tokens can't call `rt.ask_*` or `rt.notify_*`; no agent
  calls in provider artifacts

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
