---
name: model-usage
description: "Find where this instance's tokens and model spend are actually going, and report it plainly to the operator. A read-only investigation: which sessions, agents, or automated jobs are burning the tokens, what model each runs on, and whether the spend is plan quota or real dollars. Inspects the live usage surfaces (sessions, providers, model catalogue, scheduled jobs, flows); it does not edit config or code. Activate when the user says: token usage, model usage, why so expensive, what are our costs, who is using all the tokens, where is my spend going, we are burning tokens, usage report."
tier: deferred
tags: [usage, cost, tokens, spend, sessions, model, providers, report, billing]
metadata:
  openclaw:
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
  vs API key).
- **`models`** (action `list`) — compact rows carry billing per model: the
  `sub` flag = plan quota, otherwise per-token dollars (`cloud-ollama` is a
  *paid* plan, not free), and `cost:low|avg|high` (relative cost within that
  provider). `current` = what you are on.
- **`sessions_list`** — the core tool. Every session with `model`, `totalTokens`,
  `contextTokens`, `updatedAt`, and **`kind`** (`main | group | cron | hook |
  node | other`). Sort by `totalTokens`, narrow with `activeMinutes`, filter by
  `kind`; `sessions_history` opens a heavy one.
- **Operator-visible too** (point them here): `/status`, `/usage`, `/usage cost`,
  `/context list` in any chat; the topbar usage chips for provider quota windows.

## How to read it

1. **Plan + model.** `whoami` + `models` — what plan, what default model,
   plan-quota or real dollars, and is that model `tokenUsage: high`.
2. **Where the tokens sit.** `sessions_list` sorted by `totalTokens`. The
   **`kind`** column is the fastest tell: top burners on `cron`/`hook`/`node` =
   **automated** spend (something firing on its own); on `main`/`group` =
   conversation volume or a fat context.
3. **Attribute the automated burn** (when step 2 points there): the `cron` tool —
   action `list` (what is scheduled) and `runs` (how often each fired);
   `flow-runs` + `flow-triggers` (a chatty webhook or trigger lives here);
   `oc_active_runs` (a stuck or looping run). A heartbeat shows as frequent
   `main`-session runs with no operator message.

## The three usual culprits

- **Fold / memory on an expensive model.** Fold's indexing and memory calls
  arrive as `surface=fold` on the `passthrough` agent; with no routing rule for
  it they fall through to the default (flagship) model — costly background traffic
  nobody sees. Confirm with `routing` action `simulate`
  `{ surface: "fold", agentId: "passthrough" }` (if you have routing). The most
  common silent burner.
- **Something firing too often.** A schedule, flow, or webhook on a timer or
  trigger spends with nobody watching — find it via step 3.
- **Too expensive a model for the plan.** A basic plan, but the default chain
  leads with a `tokenUsage: high` flagship (from step 1).

## Report — this is the deliverable

Tell the operator, in plain language, what is eating the tokens and what changing
it would take. No predicate syntax, no config keys. *"Most of your usage is the
memory/search indexing running on the top-tier model"* — not *"surface=fold
resolves to the default chain"*.

The lever — only name one that can be pulled without touching code:

- Routing work to a cheaper model (Fold traffic, or background jobs) is a runtime
  change via the `routing` tool — see `config-routing`. Relay any billing warning
  it returns and get the operator's explicit OK first; it changes what they pay.
- An over-firing job: slow it down or disable it with the `cron` tool (see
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
