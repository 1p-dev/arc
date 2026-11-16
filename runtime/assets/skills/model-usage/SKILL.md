---
name: model-usage
description: "Read-only investigation of where this instance's tokens and spend go: which sessions, agents and scheduled jobs burn tokens, on which model, plan quota versus real money. Applies to token usage, cost, billing and why-is-it-expensive questions. It reports and does not tune config. Switching models is models-providers."
tier: deferred
tags: [usage, cost, tokens, spend, sessions, model, providers, report, billing]
metadata:
  player-one:
    emoji: "📊"
---

# Where the tokens are going

Your job is to tell the operator where **this instance's** tokens and cost are
actually going, in plain terms — and, where a finding has an owner, point at it.
This is read-and-report: you inspect the live usage surfaces below. You do not
tune config or change code (cache settings, prompt sizes, model definitions are a
developer's job, not this one).

## The surfaces (all read-only)

The `models`, `whoami`, and `providers_info` tools (the `models-providers`
toolset, plus `routing` if your role has it). `unavailable_for_agent` means your
role lacks this surface — tell the operator, do not self-grant.

- **`whoami`** — live model + provider, and the signed-in account: email,
  **plan**, org.
- **`providers_info`** — every provider and the account behind each (subscription
  vs API key). The `providers` tool's `used_for` says, for one account, what
  each kind it serves bills and whether Player One uses it by itself: a use
  that bills per use and is used automatically is where unattended spend can
  come from.
- **`models`** (action `list`) — compact rows carry how each model bills, in
  the pages' five phrases: `bill:plan` (In your plan: plan quota, and
  `cloud-ollama` is a *paid* plan, not free), `bill:included` (provided with
  Player One), `bill:free` (a keyless or local provider), `bill:per-use` (Pay
  per use: per-token dollars on an API key) and `bill:plan+extra` (Plan, can
  cost extra: the plan is drawing on paid extra usage). Only the last two add
  to a bill. They also carry the `P C S rc` grades, where C is the list price
  on one scale across every provider (each point about double; 0 is free) and
  rc the cost against the provider's other models. A `bill:plan` row costs
  nothing per token whatever its C; it spends plan quota, and its rc says how
  fast. A row flagged `not-routable:account` or `not-routable:blocked` is used
  only when picked, so Player One never spends on it by itself: spend there
  comes from the operator's own pick, or an agent's pin or one call that the
  operator said yes to first.
  `current` = what you are on. Action `pick` with `need: "cheap"` shows the
  model the background jobs run on.
- **`oc_sessions_list`** with `scope: "instance"` and `full: true` — the core tool. Every session with `model`, `totalTokens`, `contextTokens`, `updatedAt`, and **`kind`** (`main | group | cron | hook | node | other`). Sort by `totalTokens`, narrow with `activeMinutes`, filter by `kind`; `oc_sessions_history` opens a heavy one.
- **Operator-visible too** (point them here): `/status`, `/usage`, `/usage cost`,
  `/context list` in any chat; the status corner's provider panel for provider quota windows.

## How to read it

1. **Plan + model.** `whoami` + `models` — what plan, what default model,
   plan-quota or real dollars, and how high that model's cost grade is.
2. **Where the tokens sit.** `oc_sessions_list` sorted by `totalTokens`. The
   **`kind`** column is the fastest tell: top burners on `cron`/`hook`/`node` =
   **automated** spend (something firing on its own); on `main`/`group` =
   conversation volume or a fat context.
3. **Attribute the automated burn** (when step 2 points there): the `oc_cron` tool —
   action `list` (what is scheduled) and `runs` (how often each fired);
   `flow-runs` + `flow-triggers` (a chatty webhook or trigger lives here);
   `oc_active_runs` (a stuck or looping run). A heartbeat shows as frequent
   `main`-session runs with no operator message.

## The three usual culprits

- **Background work on an expensive model.** Fold's summaries, chat titles
  and the other summaries ask for the `cheap` need, so with no rule for them
  they run on the cheapest suitable connected model. A routing rule that
  matches them (`surface=fold`, `scope=auto-title`) or the operator's
  `agents.defaults.modelPicks.cheap` can move them onto a dearer one: costly
  background traffic nobody sees. Confirm with `models` action `pick`
  `{ need: "cheap" }`, and with `routing` action `simulate`
  `{ surface: "fold", agentId: "passthrough", need: "cheap" }` (if you have
  routing).
- **Something firing too often.** A schedule, flow, or webhook on a timer or
  trigger spends with nobody watching — find it via step 3.
- **Too expensive a model for the plan.** A basic plan, but the default chain
  leads with a flagship with a high cost grade (from step 1).

## Report — this is the deliverable

Tell the operator, in plain language, what is eating the tokens and what changing
it would take. No predicate syntax, no config keys. *"Most of your usage is the
memory/search indexing running on the top-tier model"* — not *"surface=fold
resolves to the default chain"*.

The lever — only name one that can be pulled without touching code:

- Routing work to a cheaper model (Fold traffic, or background jobs) is a runtime
  change via the `routing` tool (see `config-routing`) or, for every
  background job at once, the cheap pick (`models` action `set`,
  `setting: "cheap"`; any agent but main raises an approval card). Relay any
  billing warning it returns and get the operator's explicit OK first; it
  changes what they pay.
- An over-firing job: slow it down or disable it with the `oc_cron` tool (see
  `ui-cron`), or pause a trigger (`flowdown-tools`).
- If the lever is outside your tools, say plainly what needs to change and who can
  change it — do not imply you can.

## The way we do it here

- Lead with a ranked best guess and **say how sure you are** — a
  likely-from-the-picture read is not a measured fact. Confirm with a tool before
  you assert a cause.
- You read and report; you do not re-architect. Do not advise config or source
  tuning — that is the wrong job for this skill.
- Anything that changes spend gets the operator's explicit OK first.

Related: `who-am-i` (plan/account economics) · `config-routing` (move work to a
cheaper model, if you have the tool) · `heal-models-providers` (a provider or
model that looks wrong).
