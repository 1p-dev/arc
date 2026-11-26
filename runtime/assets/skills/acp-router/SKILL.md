---
name: acp-router
description: "Start, message or continue work in a coding harness (Claude Code, Codex, Kimi Code, OpenCode, Gemini CLI, GitHub Copilot CLI) by starting its harness agent with teammate, make a harness agent of your own, give it keys and a folder in its home, diagnose a failed start, a permission denial, 'ACP backend unavailable' or an account error with harness_setup and providers_info, and set a harness up for someone until it answers ('I want Claude Code', 'a coding agent on my ChatGPT plan', 'something cheap'): harness_setup's options, checks and next step. Read before starting or setting up any harness. Not for code the agent writes itself (coding-router); what is particular to one harness (headless use, a paired computer) is its setup skill (claude-code-setup, codex-setup, copilot-setup, gemini-setup and the rest)."
tags: [authentication, diagnostic, launcher, repair, harness-agent, teammate, setup, onboarding, options]
user-invocable: false
---

# Coding harnesses

A coding harness runs as a **harness agent**: an ordinary agent whose profile names the harness it runs on, its machine, routing profile (the named list of models it runs on, `config-routing`), what it may change (`mayChange`: nothing, its folder or anything), models and MCP servers. Every installation has `claude` (Claude Code) and `codex` (Codex); the operator or an agent makes more, each with its own name, instructions and settings, on Claude Code, Codex, Kimi Code, OpenCode, Gemini CLI or GitHub Copilot CLI. `oc_agents_list` shows each one with its settings as `harness`; its page is in `ui-agents`.

When someone asks for work "in Claude Code" or "in Codex", start `claude` or `codex`, or a harness agent made on that harness when one fits the work better. For Kimi Code, OpenCode, Gemini CLI or GitHub Copilot CLI, use one made on it, or make one (below).

## Getting a harness working

When someone asks for a harness ("I want Claude Code", "a coding agent on my ChatGPT plan", "something cheap", "Kimi"), the job ends with a harness agent that answers. The operator's part is at most adding an account on Accounts and answering one card where a use can bill; everything else is yours, with sensible defaults. *Why: Frank, 22 Nov 2026, "so there's not 100 places for people to go before its working for them".*

1. **Say the options, recommend one.** Load `harness_setup` by exact name (the operator's own tool: it runs only in a turn they drive) and run it for the harness (`agent`, and `agentId` for an agent they named). Its `options` are the ways that harness runs, from its definition and the catalogue: say them in a line or two (which account, a plan or per use) and recommend one, then go on unless they choose another. Every harness runs only through Arc's endpoint, on the accounts in its own list, so there is no sign-in of the harness's own to offer. Recommend a plan they already have connected; per use only where they have no plan, saying that it bills. A Claude sign-in serves Claude Code alone: Anthropic bills any other app on it, a harness through Arc included, from the extra usage the person buys on claude.ai, and refuses it without ("Third-party apps now draw from your extra usage, not your plan limits", 22 Nov 2026). So a harness other than Claude Code runs on another plan (a ChatGPT sign-in, a Kimi Code key). *Why: Arc moves it between accounts at a limit and shows its sessions on Admin › Harnesses.* For a want rather than a harness, match it to a harness and an account they hold (`harness_pools` `list` shows what each could run on).
2. **Fix what `checks` says, until `ready`.** `nextStep` is the first failing check. With `nextStepBy: "agent"` take it yourself, with the tool it names (`harness_pools` `add`, `agent_create`, `harness_agent_update`, `routing`), then run `harness_setup` again. With `"operator"` tell them in one line, with its link, and stop until they say it is done: adding an account is done on [Accounts](/admin/accounts), the usual way. A key, as distinct from a sign-in, you may connect for them in the chat instead (`provider-setup`); a sign-in (Claude, ChatGPT) is theirs. Before a step that raises a card, say how the account bills.
3. **Leave the rest at its defaults.** Its harness's own routing profile, the automatic model, Its folder, the harness's own effort, Arc's MCP only. Where no harness agent runs the harness, make one in the current project, with an id of its own such as `kimi-code`: a harness's own id (`kimi`, `opencode`) is reserved. Change a default only when the person asked, or a check names it.
4. **Check it answers.** Once `ready`, give it the person's task if they gave one, else one line (`teammate` start, asking it to reply that it is ready), and tell them when it answers that it is ready and how to reach it. That line is the test: there is no separate test tool. When it fails, its error says why; run `harness_setup` again for the check that names it.

## Starting one

A person opens a chat with a harness agent by writing to it, like any agent. An agent starts one with `teammate`:

```
teammate({ action: "start", agentId: "claude", title: "<a few words>",
           message: "<the work>", folder: "<a folder in its home>", keys: ["vault:{item-id}"] })
```

- **Every session starts in the agent's home,** its workspace, which holds its `AGENTS.md` and `ROLE.md`; both are read into its instructions at every session start. `folder` names a folder inside the home to start in, relative to it, such as a repository cloned there or a worktree made there, so that repository's own instruction files load too. Left out, it starts in the home. A folder outside the home is refused, through a link too. *Why: the home is where its instructions live, and the harness goes where the work is from there, as a developer does.* The home's absolute path is `detail.workspace` in `oc_agents_list({ agentId, detail: true })`.
- **The harness is the agent's,** never the start's: a start that names `harness` or `cwd` is refused. For another harness, start another harness agent.
- **On a paired computer** (the operator sets the agent's machine on its page), the session starts in the agent's own folder on that computer, so leave `folder` out (`machines-sidekick`).
- **Who may start one:** a session whose tools include coding harnesses (`oc_sessions_spawn` among its tools is that mark), not sandboxed, in a turn from inside this installation. *Why: a harness runs on the host with full access to its folder.*
- **Its model** is the agent's own default, else its routing profile's first model one of its harness's accounts can serve (its own `routingProfile`, else its harness's built-in one, which is the routing rule for `harness:<name>`; `config-routing`). Name a `model` only as for any start. To run a harness on another family's models (Claude Code on GPT, Codex on Claude, any of them on OpenRouter), give its agent a routing profile with those models (`routing` `set_profile`, then `assign_profile` or `harness_agent_update` `routingProfile`) and put an account of that provider in the harness's own list (`harness_pools` `add`): a profile never adds an account.

## Talking to it

- **It answers you itself,** with `manager_respond` or `teammate`, as any agent does; what it writes in its own chat stays there, so you need not poll, and a failure reaches you from Arc. Read the whole chat with `oc_sessions_history` on its key.
- **Follow-on work goes to the same session** (`coding-router` says when): `teammate` send to its key or label. A message sent while it works joins its running turn without cutting it; if the harness cannot take it there, the send's answer says `delivery: queued` and it gets the message as a turn of its own. Send one mid-turn only to change its course or answer it. Every send to an idle harness starts a turn, so do not send one only to thank it.
- **It takes your sends as its manager's:** its first instructions name you, and each send from you is tagged "From your manager"; a message from any other session reaches it as a teammate's.
- **It reports or asks with `manager_respond`** on the Player One MCP; that arrives in your chat as `[agent "<its session key>" via MCP, not the operator]`. Answer with `teammate` send. It also has the agent tools its policy allows over that MCP: `teammate` and `journal` are in its list from the start, and it finds, loads and calls the rest with `tools_search`, `tools_load` and `tools_call`, so a brief that needs one names it. Every harness has that MCP, on this installation and on a paired computer; a computer whose Sidekick is too old to carry it refuses a harness other than Claude Code, saying to update Sidekick.

## Keys

A harness reads a key from a file. Ask the operator to grant the key to the harness agent (`oc_vault` `access_request`, `access: "file"`, `principalType: "harness"`, `principalId` the agent's id, as `vault-use` says), then name it as `vault:{item-id}` in `keys` on the start. Its first instructions name the environment variable that holds each file's path; the file stays while the session lasts and goes when it ends, is stopped or the grant is withdrawn. Never ask it to print a key, and never put one in a message to it.

## Making one

`agent_create` or `agent_forge` with `harness`: `{ name: "claude" | "codex" | "kimi" | "opencode" | "gemini" | "copilot" }`, and optionally `routingProfile` (a routing profile's id, else its harness's own), `mayChange` (`folder` by default; `nothing` is read-only; `anything` installs tools and changes any file, its sandbox off), `model`, `models`, `mcpServers`; no `profile`, `tools`, `skills` or `sandbox`. It is made with its home and a starting `AGENTS.md`, which you or the operator edit. `harness_agent_update` changes its settings later. Set or change its default `effort` only when the person asked for a level: you may give any level its harness takes, but a higher one costs more on every turn of every chat with it. Making or changing one takes the same standing as starting one. Some settings are the operator's alone: the machine, letting a read-only agent change anything again, and an MCP server that needs a secret; `ui-agents` has the page where they are set. On this installation you may give one `anything`, since the container is the limit; on a paired computer that waits for the operator's yes on a card: pass `mayChange: "anything"` alone with a `reason`, and the answer is `pending` with the card's request id until they answer. There is no `account`: every harness runs through Arc on its own list, and a block that names one is refused.

## Runtime and accounts

Arc's own ACP client, built into the gateway, runs every harness from the adapter command the harness's definition pins (below). Sessions stay open between turns. Claude Code's adapter serves many sessions from one process, each still running its own Claude Code under it; Codex, Kimi Code, OpenCode, Gemini CLI and GitHub Copilot CLI get an adapter process per session. A stop ends only that session, never a sibling.

Arc answers the harness's own approval prompts with the option that allows that one call, never "always"; a prompt with no allow-once option is refused. A read-only harness agent's edits and commands are refused. If a session reports a permission denial, report the exact prompt rather than changing authentication.

Every harness runs only through Arc's endpoint: it calls this installation's model endpoint with a key Arc makes for the session, served from the accounts in its list on Admin > Harnesses (`ui-harnesses`) and the models of its agent's routing profile. No harness uses its own login or a key of its own (Frank, 22 Nov 2026): when a session cannot go through Arc (no model, or no account in its list for its profile's models) its start fails, saying why, so fix that and do not sign the harness in. An OpenCode agent made with no model and no profile is given the first model its list can serve, or is refused with a line saying to choose one. A GitHub Copilot account joins Copilot CLI's by itself, and a Google key goes in Gemini CLI's on the operator's card (`copilot-setup`, `gemini-setup`). A GitHub Copilot CLI session runs on one model, its agent's: a different model applies from its next session. The one exception is Antigravity CLI (`antigravity`, Frank, 26 Nov 2026): it runs on the person's own Google sign-in, only on the paired computer where that sign-in was made, never through Arc's endpoint and never on this installation (`antigravity-setup`).

An expired, revoked or invalid provider token is account state, not an isolation failure. Report the provider's exact error and ask for reconnection.

When a session cannot be resumed (after a restart, or when its adapter no longer holds it), Arc opens it again once and, failing that, carries the chat on in a new session with none of the earlier turns: a line in the chat says so, and the harness is told to tell the person. Give it again what it needs from earlier; do not resend the whole history.

When an account a harness runs on reaches its usage limit, Arc's endpoint moves the request to the next account in its list, then to its profile's next model where the harness's wire can take it, as its profile's option at a limit says (Switch account, the default; Wait waits for that account's reset). If every account it may use is resting, the turn ends with a message naming the provider and the earliest reset: wait for it or tell the operator, and do not retry before then.

## Setup, diagnostics and recovery

Setting a harness up is "Getting a harness working" above. `harness_setup` turns on the `acp` config, installs the CLI where the harness's sessions run it, checks that its list can serve its agent's models, and needs no restart.

When a start fails or an account's validity is unclear, load `providers_info` and `harness_setup` by exact tool name. Call `providers_info` first: `current: true` is the account the provider proved most recently, and `accountOrder` is the fallback order. Then run `harness_setup` for the harness and the agent: its `checks` read the start's own route decision, so the failing one says why a start would not go through. A one-line `teammate` start then proves it end to end.

When a start reports that the ACP backend is unavailable: run the harness's setup path, or `/acp doctor` for a precise runtime error; start it once more; if the runtime is healthy and the harness still fails, run `harness_setup` and report its failing check, or the exact adapter or permission error the start gave.

The `/acp` commands (`status`, `model`, `steer`, `cancel`, `close`, `set`, `doctor` and the rest) work on a harness chat that is already open; a chat is opened by writing to the agent, or with `teammate` start.

## Adapters

Adapter commands, from each harness's definition:

- `claude -> npx -y @agentclientprotocol/claude-agent-acp@0.109.0`
- `codex -> npx -y @agentclientprotocol/codex-acp@1.13.1`
- `kimi -> kimi acp`
- `opencode -> npx -y opencode-ai acp`
- `gemini -> gemini --acp`
- `copilot -> copilot --acp --no-auto-update --secret-env-vars=...` (the variables it keeps out of its shell)

These are names to recognise, not commands to run. A command comes only from the harness's definition: no config file or agent setting changes it. The Claude Code and Codex adapters run their own bundled CLI (Claude Code 2.1.328, Codex 0.156.1), not the one on PATH, which stays for the person's own use and for the setup checks.

**Never `npx` or `npm install` an adapter yourself.** The runtime fetches what it needs on first use. Each distinct command leaves its own install tree of about 500 MB in the package cache, so a hand-run `npx` of another version adds a second tree beside the pinned one rather than replacing it. If an adapter looks broken, run the setup and smoke-test path above: reinstalling by hand is not a repair.

When relaying a diagnostic result, give the harness's final reply or the exact actionable error, and keep process noise and credential paths out of it.
