---
name: who-am-i
parent: models-providers
description: Check which model you are actually running on and which subscription account / plan is behind it (Claude Code, ChatGPT, etc.). Load when you need to confirm your live model or report the signed-in provider account / plan.
metadata:
  player-one:
    emoji: "\U0001FAAA"
    always: false
---

# Who am I (model + provider account)

Two read-only tools answer "what am I running on right now": the `whoami` and
`providers_info` tools.

## `whoami` — your current runtime identity

Returns, for THIS session:

- `model` / `provider` — the model the session last ran with (the actual model,
  read from the session, not just config) and its provider id (`anthropic`,
  `openai-codex`, `xai`, ...).
- `providerName` / `vendor` / `providerTitle` — the same brand the UI pickers
  show (e.g. "Claude"), the company ("Anthropic"), and the product
  ("Claude Code"). Prefer `providerName`; use `vendor` when the company matters.
- `contextPct` / `contextBucket` / `contextWindow` — how full your context is.
- `account` — the signed-in subscription behind that provider, when it is an
  OAuth one (Claude Code / ChatGPT): `email`, `planLabel` (as marketed, e.g.
  "Claude Max 20x", "ChatGPT Pro"), `orgName`, plus a raw `details` bag.
- `note` — set when there is no account to show (API-key provider, or the
  account has not been captured yet).

`whoami` reports the run's live identity only. Whether the operator has switched an account off is read from the `providers` tool's account rows, and switching one on or off is the operator's, on the Providers page.

Every active agent has `whoami`: it reads your own session and the account serving it, so a worker or a teammate can check what it is running on before deciding whether to switch. `providers_info` is the main agent's, because it reads every provider and account on the instance.

This is the model/subscription identity. It is NOT the chat sender — for the
person you are talking to, the `/whoami` command shows the sender id.

## `providers_info` — everything configured here

Lists every configured provider on the instance and the account behind each
OAuth subscription. Each entry carries both the raw `provider` id and the
friendly `name` (brand, e.g. "Claude" / "ChatGPT" — same as the UI pickers),
`vendor` ("Anthropic" / "OpenAI"), and `productTitle` ("Claude Code"), plus the
account (`email`, `planLabel`, `orgName`, `rateTier`, and the full `details`).
Render `name` by default; reach for `vendor` or `provider` when it matters. Use
it to see what else is available, or to read a field `whoami` summarised away.

For the runnable model catalogue (list, search) or to switch this session's
model, use the `models` tool — contract in the `models-providers` router skill.
That switch is yours whatever agent you are, and it pins your session exactly as
the operator's picker would — but you use it only when the operator asked for a
particular model or effort, or an instruction you are following names one;
otherwise leave the routing alone. The instance-wide actions beside it are the
main agent's.

## Reading the account

- The two providers differ in shape (different offer models), so branch on
  `account.provider`. Claude exposes org + rate tier; ChatGPT may not have an
  org unless captured at sign-on.
- `planLabel` is already human-ready — quote it directly.
- A missing `account` is normal for API-key providers; say "API key configured"
  rather than inventing an identity.
- The access token is never exposed; you only ever see the parsed profile.

## Cost and capability (context when explaining to the operator)

- Subscription auth (Claude Code, ChatGPT, Grok run on the operator's own
  consumer plan) is generally far cheaper per unit of work than per-token API
  keys, because the providers heavily subsidise it. True as of early 2026, but
  the subsidy can change, so describe it as the current situation and do not
  promise it will last. If the operator wants live pricing or specifics, check
  the web (`web_search` / `web_fetch`) rather than quoting figures that may be
  stale.
- Models behave differently: speed, reasoning depth, tool-use style, context
  window. Choose by fit for the task. But every model in Player One's catalogue is a
  frontier model that can drive agentic work. Models from before early 2026 were
  removed, because they could not reliably run agentic workloads like Player One, so
  there is no "too weak to drive the agent" option here. The differences are
  about fit, not a capability floor.

## When to use

- The user asks "what model / plan / account am I on", or which subscription is
  paying for this.
- You need to confirm the live model before reasoning about its limits.
- You are reporting provider/account state to the operator.
