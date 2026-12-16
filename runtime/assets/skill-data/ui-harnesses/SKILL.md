---
name: ui-harnesses
description: "The Admin Harnesses page (/admin/harnesses): a tab for each coding harness Arc runs through its endpoint (Claude Code, Codex, Kimi Code, OpenCode, Gemini CLI, GitHub Copilot CLI), with its own list of accounts and which are cooling, what it does at a limit, its model, whether it reports to its maker, and its live sessions. Load when the operator asks why a coding session waits or stopped, which account a harness is using, wants an account added to or taken out of a harness's accounts or their order changed (Add account, a row's Remove, the grip, Allow, or the harness_pools tool), wants OpenCode to run on one of their accounts, asks which account bills or why one is skipped, asks what happens when an account reaches its limit, or wants a harness to wait instead of switching account, or asks whether a harness sends telemetry or usage reports to its maker, wants that or Claude Code's claude.ai connectors turned off or on (Reporting), or asks about routing profiles (the Profiles tab: making, editing or deleting one, which models a harness runs on)."
tags: [harnesses, harness, routing-profile, routing-profiles, profiles, profiles-tab, claude-code, codex, kimi, kimi-code, opencode, gemini, gemini-cli, copilot, github-copilot-cli, coding-harness, coding-session, pool, accounts, harness-pools, harness_pools, account-list, add-account, remove-account, reorder, drag, joined-by-itself, needs-your-ok, allow, pay-per-use, cooling, cooldown, clear-cooldown, resting, limit, at-a-limit, switch-account, wait, fall-over, fallover, on-limit, waiting, sticky-account, model, sessions, usage-limit, reporting, telemetry, usage-reports, error-reports, connectors, claude-ai-connectors, do-not-track]
parent: ui-admin
metadata:
  player-one:
    emoji: "🧰"
disable-model-invocation: true
---

# Admin → Harnesses

The page is **Harnesses** (`/admin/harnesses`, third under Admin → AI Providers) with four top-level tabs: **Coders** (the default bare route `/admin/harnesses`, listing every coding agent by project with its harness, inline machine picker, effective account pool or machine sign-in, optional seat readout, and live chats), **Machines** (`/admin/harnesses?tab=machines`, paired computers, optional per-machine seat limits, and machine-signed-in Antigravity sign-ins), **Harnesses** (`/admin/harnesses?tab=harnesses` for fallback defaults across harnesses, plus per-harness configure deep-links at `/admin/harnesses/<name>`: `claude`, `codex`, `kimi`, `opencode`, `gemini`, `copilot`, `antigravity`), and **LLM Endpoints** (`/admin/harnesses?tab=endpoints`, covered by the `ui-endpoints` skill; `/admin/endpoints` redirects here). Shared **Routing Profiles** live on **Admin → Routing & Models → Profiles** (`/admin/routing/profiles`; `/admin/harnesses/profiles` redirects there; covered by `ui-models`).

Harnesses split into **two technical transport modes** (coded for technical capability only; the user decides account use):

- **Endpoint-routed** (`Claude Code`, `Codex`, `Kimi Code`, `OpenCode`, `Gemini CLI`, `GitHub Copilot CLI`): harnesses that run through Arc's custom API endpoint and key. Instead of a per-harness account editor, each harness binds to a shared **Account Pool** (defaulting to **Default Pool**) and a **Routing Profile** (or its built-in profile `claude-code`, `codex`, `kimi-code`, `opencode`, `gemini-cli`, `copilot-cli`).
- **Machine-signed-in** (`Antigravity`): harnesses that cannot point at a custom Arc endpoint and run using each paired Sidekick computer's own sign-in.

Arc's skills and logs sometimes call a rate-limited account "resting", while the UI says **Cooling** -- say **Cooling** to the operator. Talk about "which pool Claude Code uses" and "what it does when an account reaches its limit", not rules or scopes.

## Mode 1: Endpoint-routed harnesses

Each endpoint-routed harness tab has five sections:

- **Pool & Accounts** -- picks which **Account Pool** serves this harness (the chooser a chat's pool uses, without Inherit, with **Create pool…** at its foot to open the Pool Settings modal, where each account shows its standing before its billing) and which **Routing Profile** selects its models (linking to `/admin/routing/profiles`). Below the pickers sits a read-only preview of accounts in that pool with each account's service logo, name (`<name> (<service>)` when two accounts share a name), `<Service> · via CLIProxyAPI` tag where applicable, billing badge, session count and standing (**Ready**, **Not used in Arc**, **Cooling** with countdown and reason, **Turned off**, **Extension not installed**, **Disabled in router**, **Router unreachable**, **Signed out**, or **Needs OK**; an account not used in Arc is muted and not counted ready), plus **Edit pool** to change pool membership, order or capability switches on Accounts & Pools. If a harness points at a deleted pool, the page shows a plain-English notice prompting the operator to pick another pool. Accounts, billing, sign-ins and pool membership live on Accounts & Pools (`ui-providers`); a profile never adds accounts outside the bound pool. This pool is the fallback: a harness agent's chat runs on its chat's pool, else its project's default pool, else the agent's own pool (its Settings › Model page), else this one, and a pool named at one of those steps that is missing or unreadable gives the chat no account rather than falling through. Antigravity has no pool: it pays with each machine's own sign-in.
- **At a limit** -- **Switch account** (`fallover`) or **Wait** (`wait`), stored on the harness's built-in routing profile. **Switch account** rotates a session to the next ready account in its pool (waiting only when every eligible account is cooling); **Wait** keeps the session on its account until its limit resets. Needs the harness's model chain chosen first; while sessions wait, a notice shows how many and when the earliest returns.
- **Model** -- the harness's built-in routing profile model chain (first model first; drag, effort, **Add a model**, **Apply** / **Discard**). A profile picking models by role, need or Auto is read here and edited on **Routing & Models**.
- **Reporting** -- telemetry and connectors sent to the harness's maker. Both switches start **off by default** on every machine, and only the operator turns one on. **Reporting to `<maker>`** (Anthropic, OpenAI, Google, GitHub, Moonshot AI): off sets the harness's documented telemetry-disable switches (named in the help line, along with side effects such as Claude Code's auto-update, `/feedback`, `/bug`, `/share`, session survey and feature flags like Remote Control, `/restart`, `/import`); on leaves them unset. Claude Code also has **Load my claude.ai connectors** (off sets `ENABLE_CLAUDEAI_MCP_SERVERS=false`). Antigravity CLI's page (machine-signed-in) has the same **Reporting to Google** row: off starts `agy acp` with `--disable-telemetry`; on leaves it out, and what Google then collects also follows **Enable Telemetry** in agy's own `/config`, which Google keeps with the signed-in account. It is one setting for the harness, so it covers every computer and sign-in that runs Antigravity CLI. OpenCode sends no telemetry and has no switch. Changes take effect on a running session's next turn.
- **Sessions** -- newest activity first (12, then **Show all**): label, status (**Working**, **Idle**, **Waiting for an account**, **Cut off**, **Stopped**, **Needs attention**), serving account (**No account yet** until first request or after restart), reset time when waiting, and last activity. Clicking a row opens the chat.

## Mode 2: Machine-signed-in harnesses (Antigravity)

- **Machines tab (`/admin/harnesses?tab=machines`)** -- lists every registered computer (this server, paired Sidekick computers, SSH servers) with online/SSH state, running session count, optional seat ceiling (**Limit (optional): None** by default, edited via **Set limit** / **Change** without forcing a fixed seat count), Antigravity coder sign-in stores per machine (**Isolated store**), per-sign-in weekly and 5-hour quota when reported by the computer, limit hits today, **Sign in again** (runs interactive sign-in on that computer; credentials never leave it), coder links back to **Coders**, and the **Default machine for new Antigravity sessions** picker.
- **Paired machines (per-harness `/admin/harnesses/antigravity`)** -- lists paired Sidekick computers and their own sign-ins with online state, sign-in status, **Quota healthy** / **Quota low** / **Quota exhausted** badge, active vs stale session counts, and a **Default machine** picker for new sessions. When a machine's provider extension is absent, its row dims with an **Extension not installed** badge instead of sign-in and quota badges. Credentials stay on each computer: Arc never copies credentials or silently rotates Google logins across machines.
- **Quota hold (per-harness `/admin/harnesses/antigravity`, machine-signed-in harnesses only)** -- a row under **Default machine for new sessions**: a whole percentage from `0` to `50` (`0` uses all the quota), saved on Enter or when the box loses focus, with **Use default (3%)** once a hold is chosen (the default as the gateway reports it). New coders wait when that much of the quota is left; endpoint-routed tabs have no such row.
- **Quota & stale sessions** -- for Antigravity CLI 1.5.30+, Arc reads per-group quota on each eligible machine via `agy usage --json` roughly every 5 minutes (and on demand via `harnesses.quota.refresh` with a 60-second floor, or once on a limit error; older CLI versions or failed reads report `not_reported`). When a group's quota drops to or below the hold threshold (default `3%` remaining on either the 5-hour or weekly bucket; operator-configurable via `harnesses.settings.set` `quotaHoldPercent`, `0` = off), new starts on that group wait until reset while running sessions continue and reactive "quota reached" errors still pause the sign-in immediately. When a machine's quota runs out, Arc reports it once; when sign-in or quota renews on that machine, pre-outage sessions are marked stale so they can be replaced cleanly instead of looking idle.

The page refreshes on cooldown changes, every 15 seconds while open, and when a cooldown timer expires.

## Acting on this page

- **Pools & cross-payer guard:** use the `routing` tool's `pools`, `assign_pool` and `check_pool_capability` actions (`ui-providers` has the pool rules). Pools decide *whose accounts run and pay*; routing profiles and rules decide *which model runs* inside that pool. Agents may switch freely among pools allowed for their project; crossing to a pool outside the project's allowed pools raises one confirmation card naming the pool and who pays.
- **Getting a harness working:** `acp-router`'s `harness_setup` checks the bound pool and profile and names the one missing step (pool binding, model, or operator sign-in on Accounts & Pools).
- **Profiles, Model & At a limit:** use `routing`'s `profiles`, `set_profile` (`profile`: `claude-code`, `codex`, `kimi-code`, `opencode`, `gemini-cli`, `copilot-cli`, or a custom id; `models`, `onLimit`: `fallover` or `wait`), `remove_profile`, and `assign_profile`. Leaving `models` out changes `onLimit` only (requires models chosen first).
- **Clear cooldown:** use `providers` clear-cooldown for one account by its account id (never bare provider id, which clears every account of that provider). If the upstream router still holds the account, tell the operator plainly and point to **Clear in `<router>`**.
- **Reporting and connectors:** use `harness_pools` `set` (`harness`, `setting`: `reporting` or `connectors`, `value`: `on`, `off` or `default`) only when the operator asks in their own message (the tool refuses any other turn). Before turning reporting on, state what it sends and to whom; before leaving it off when they ask about Claude Code Remote Control or `/restart`, note that off stops those feature flags.
- **Waiting sessions:** the runtime moves sessions automatically at a limit (or waits when **Wait** is set). Leave a waiting session alone rather than respawning it.

## Related places

Build real markdown links from these routes (or use `page.navigate` when asked):

- Accounts & Pools, to connect accounts, manage pools and routers, or turn accounts off -- `/admin/accounts`
- Routing Profiles (shared by Pools and Harnesses) -- `/admin/routing/profiles`
- Routing & Models (Chat & Rules, Effort, Other Uses) -- `/admin/routing`
- Coders (first tab here) -- `/admin/harnesses`
- Machines (second tab here) -- `/admin/harnesses?tab=machines`
- Harnesses defaults (third tab here; per-harness configure at `/admin/harnesses/<name>`) -- `/admin/harnesses?tab=harnesses`
- LLM Endpoints (fourth tab here) -- `/admin/harnesses?tab=endpoints`
- Connect a coding harness to this installation over MCP -- `/admin/mcp/harnesses`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Full, except operator-only confirms: you explain pools, modes and states, inspect and assign pools (`routing`), manage routing profiles (`routing`), clear a single account's cooldown (`providers`), and toggle Reporting/connectors only on the operator's direct message (`harness_pools`). Pool membership/billing changes that add a billable account and cross-payer pool switches require the operator's confirmation; connecting, renaming and turning accounts off live on Accounts & Pools.
