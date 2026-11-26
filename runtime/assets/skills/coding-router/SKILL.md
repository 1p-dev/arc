---
name: coding-router
description: "Decides how a coding request gets done: write code, build an app or script, implement a feature, refactor, debug, fix a failing test or build. Bounded or mechanical work goes to the coder agent inline with the claudeish, codexish or geminish method; advanced or multi-file work is offered to a harness agent (Claude Code, Codex and the others, started with teammate through acp-router) for the operator to choose, or, when they are away, chosen for them without a question, with its heavy work on a remote machine with memory (a paired computer, through machines). Anything bigger than a small script gets a git repository before a coder starts, named in its brief, and follow-on work goes to a warm coding session on the same repository before a new one. Also says how to show the web or HTML output a build made (file tab, hosting, dev server) and which setup skill installs a missing harness. Read before any coding request."
metadata:
  player-one:
    emoji: "🧰"
tier: deferred
tags: [coding, routing, triage, orchestration, harness, claude-code, codex]
disable-model-invocation: true
---

# Coding Router

**First, a harness agent already here.** When the request names a harness ("get Claude Code to…", "have Codex…") or the work goes to one, look in `oc_agents_list` for a harness agent on it (`claude` and `codex` are on every installation) and start it with `teammate` (`acp-router`). Naming the harness is the person's choice, so ask nothing first. Offer setup (`claude-code-setup` and its siblings) only when no harness agent on that harness exists, or its start fails saying what is missing. *Why: a harness agent calls models through Arc's own account and needs no sign-in of its own, so a setup question stalls work that was ready to start.*

## Objective

A coding request just arrived. Before you start typing, do two things: **pick the right mechanism**, and **be honest with the user about what this platform is and isn't best at.** Arc's in-chat agent loop is excellent for bounded, well-scoped code work. It is *not* the strongest tool for large, open-ended, multi-file engineering — for that, a specialised coding harness (Claude Code, Codex) will produce materially better results, and the user deserves to know that rather than watch a general loop grind through it.

This skill is reached directly from `common-router`. It owns the coding mechanism choice; the actual work is done by the coding agent, harnesses, and craft skills it points at.

Load `work-router` only when coding also needs a coordinated background job, a scheduled or repeatable process, a stateful flow, or a genuine inline-versus-job decision. Size alone does not require it: a large change handled by one coding harness remains on this route.

## The honest framing (say this, don't hide it)

The platform's value is that everything lives in one place — your context, memory, tools, channels. The trade-off is that the main agent loop is a *generalist*. Specialised harnesses are purpose-built for sustained autonomous coding: deeper repo reasoning, tighter edit/verify loops, better long-horizon focus. So:

- **Small, bounded work → keep it here.** Spinning up a separate harness would be slower and add friction for no gain.
- **Big, complex, multi-file work → recommend the harness.** Tell the user plainly, then let them choose. Never silently route a hard job into the general loop and hope.

## Step 1 — Classify the coding work

**Tier 1 — Bounded / mechanical.** One file or a tight set; a clear, checkable deliverable; the kind of thing that finishes in one focused pass.
- Examples: fix a failing test, make it compile/lint-clean, implement a function to a spec, a small targeted change, triage-and-patch a build break.
- **Action:** handle it inline with a **coding model**. Spawn a coding-scoped worker (Step 3) and adopt the craft in `claudeish` / `codexish`. No need to ask the user — just do it well.

**Tier 2 — Advanced / complex.** Multi-file features, architecture or design decisions, large or risky refactors, anything open-ended or spanning subsystems.
- Examples: "build auth across API, DB and UI", "refactor the routing subsystem", "design and implement a new feature end-to-end".
- **Action:** **notify the user, then let them pick.** Ask with a card from the `one-tap` recipe with a short, plain-language message: this is advanced work, a specialised coding harness (Claude Code or Codex) will likely do it better than the in-platform loop, and here are the options. Wait for the choice — do not auto-launch, unless they are away (below).

  Offer these options:
  - **Claude Code** → start the harness agent `claude` (`acp-router`), or one made on Claude Code that fits the work.
  - **Codex** → start the harness agent `codex` (`acp-router`), or one made on Codex.
  - **Stay inline** → proceed here with `claudeish` / `codexish` craft and a coding-scoped worker (Step 3). Honour this if the user prefers to keep it in-platform.

  Where a chosen harness runs is a second choice: this machine, or one of the operator's own computers paired through Sidekick, which a harness agent runs on once the operator sets that computer as its machine on the agent's page (a server they added becomes one by running Sidekick). Recommend a remote machine with memory for its heavy work (full suites, builds, browsers, big installs never run in this instance's own container: `machines`, Heavy work), and help them set one up when they have none. Load `machines` before you start one; it lists the machines, says how to take a seat, and has you ask, the first time, where to run it. There, as here, the harness calls this installation's model endpoint with a key Arc makes for its session, never its own login or a raw provider key (`machines-sidekick`).

  Frame it as a recommendation the user can override, not a refusal. Example wording: *"This is a sizeable, multi-part change. A dedicated coding tool like Claude Code or Codex will usually do this better than me working in chat — want me to hand it to one, or shall I take it on here?"*

  **When the user has said they are away or offline** ("I'm going out", "I'll be offline all day"), do not ask: nobody is there to answer, so the work would wait for hours, which is why `work-router`'s job rule starts a job for them without asking. Pick the default yourself: a harness agent already here, run on this machine; with none, stay inline, since setting one up needs their sign-in and changes config they have not seen. Say which you chose and why in a line they will see when they are back, and carry on.

**Unsure which tier?** If a task looks bounded but you discover mid-way it's sprawling (more files, design calls, cross-cutting), stop and re-classify upward — surface the harness option then. Cheap to escalate, expensive to deliver a half-built mess from the wrong tool.

**Either tier: code bigger than a small script lives in a git repository before a coder starts,** so it has history, review and a way back, and other agents can work on it. Use the operator's own repository or one already indexed here (`context_search({ action: "sources" })` lists this project's Fold sources), or offer to create one, rather than letting code pile up in loose workspace files. Name the repository and the branch or worktree in the coder's brief, or in a harness's prompt. Many people asking for code have never used one, so offer it in their words, not git's: a repository keeps every version of the code, so you can see what changed, undo a mistake and let several helpers work on it at once without getting in each other's way.

**The repository, before the coder starts.** Settle these once when you route the work, so the coder is not left asking:

- **In sync:** the coder starts from the branch brought up to date with its remote, the way the repository's rules say (pull, rebase), so the work is not built on a stale tree and does not collide at the push.
- **Pushed when finished,** if allowed, so remote agents can take part (`coding-best-practices`).
- **One worktree per agent** when several agents or threads work on one repository at once, unless its rules say otherwise, so their edits never mix in one folder. A lone agent needs none.
- **No `AGENTS.md`:** when the repository will be worked on again (a project, not a one-off fix in someone else's code), suggest one, once, in plain words (a short guide in the project that every helper reads first): the rules any agent there needs (how it builds and tests, where tests run, branch and commit rules), and as it grows a `dev-skills/` folder for how to work on it and runbooks for operating it. Write it only on a yes, and save the answer to memory with the repository's name, so nobody asks again.

**Web or HTML output? Inspect the SHAPE before you show it — the wrong method breaks it.** After any coding work (especially a harness build) produces web output, look at what was actually created, then pick the method by shape:

- **An HTML file, alone or with its own CSS, JS and pictures** → a `panels` `file` tab, no hosting.
- **A static app with scripts that fetch or `import` other files at run time, pages that link to each other, browser storage, forms or pop-ups, results posted back into chat (`interactive-page`), or a link to share** → **`hosting`** on the *folder* (static mount at `/__files__/<guid>/`, **relative** paths), then a `panels` `url` tab on the mount. A `file` tab runs the page sandboxed.
- **Framework / needs a build or dev server** (Vite, Next, anything with a running server) → `hosting` `host-app` (or a dev server) + a `panels` `url` tab.

For anything beyond a one-file tab, load **`website-builder`** (via `hosting-router`) — it owns building + serving + the temp-vs-permanent decision. Don't improvise the deploy.

## Step 2 — Whoever does it, bring the craft

Inline or harnessed, load the working method: `claudeish` (plan → search Fold → read → surgical diff → verify), `codexish` (scope → decompose → verify → durable guidance), or `geminish` (reason-act-observe loop → ground in live sources → load real context). They map the best coding agents' discipline onto Arc's tools. Don't re-derive it.

The house rules for the code itself, a checklist before starting and code kept in small pieces the next agent can understand, are `coding-best-practices`. A coding agent and a coding job worker carry it already; load it when you write the code yourself.

## Before you start a coding session, reuse a warm one

Keep one coding session per repository or area. A harness session or `coder` worker that is idle or just finished there gets the follow-on work, when sending it is practical, the work follows on from what it did, and its warm context and cache are worth more than a fresh start that has to read everything again. Start fresh when the work is unrelated, its context is nearly full (its token count in `oc_sessions_list` with `full: true`), or it is on the wrong repository or branch. Never redirect one that is running: queue the change and send it when it finishes. A `coder` worker gets it with `teammate` send (`delegate`), a harness session as `acp-router` says.

## Step 3 — Send coding work to a coding agent

For inline Tier 1, or "stay inline" Tier 2, start a chat with the `coder` agent through the canonical teammate transport. Give it a self-contained brief:

```
teammate({
  action: "start",
  agentId: "coder",
  message: "<self-contained coding brief>"
})
```

`teammate` returns after durable acceptance with the new canonical `sessionKey`. The explicit reply is injected here automatically.

For a persisted job task, use the coordinator's atomic `task_spawn_worker` path instead. It owns task claim, worker creation and lifecycle delivery; do not replace it with a generic teammate chat.

## Step 4 — A harness runs on its routing profile's models, which the platform picks

This is the opposite of Step 3. A harness (Claude Code, Codex, Kimi Code, OpenCode, Gemini CLI, GitHub Copilot CLI) does **not** use Arc's model router or `taskType` for its turns: it runs the models of its agent's routing profile, always through Arc's endpoint. A harness's built-in default is often wrong for coding (the Codex adapter's default is a `gpt-*-codex` variant that ChatGPT-subscription accounts reject).

**So do not pass a model when you start one.** The session takes the harness agent's own default model when its settings name one, else its routing profile's first model its harness's list can serve (`config-routing`, "Routing profiles" and "Coding-harness model selection"): the agent's own profile, else its harness's built-in one, which is
- an **operator rule** on `scope=harness:<name>` first;
- else the **catalogue's recommended coding model** for the harness's provider, for subscription-billed harnesses (Claude Code, Codex), translated to the harness's own id (a bare Codex model id plus a separate high-reasoning option, or Claude `opus`);
- if the harness rejects the id, it falls back to its own default.

To run a harness on another family's models (Claude Code on a GPT or OpenRouter model), give its agent a routing profile with them and put an account of that provider in the harness's list (`acp-router`, "Its model"). Gemini CLI reaches Google's models only.

To change a running session's model or effort, use the chat's model picker, or `/model` and `/think` typed in its chat, which Arc sends to the adapter as ACP config options at its next turn. A harness can only use models its list's accounts serve, and only the effort levels its harness takes for the model; one that takes none (Gemini CLI) shows no effort. Do not encode Codex reasoning effort in the model id; current adapters take it as a separate session option.

## Harness setup is one-time — record it ready, don't re-run it

A harness's setup **persists per instance**: the CLI (in the tools directory shown in the system prompt), the `acp` config and its list of accounts all survive restarts and image rolls. So once a harness is installed and verified, do NOT re-run the whole install + smoke test every session:

- **Check first.** When you load a `<harness>-setup` skill, read its **NOTES** — if it
  records the harness as set up + verified on this instance, use the harness directly.
- **Cheap re-confirm only if unsure.** `harness_setup({agent})` reports `ready` and its `checks` with **no model call**: trust that. Send a one-line `teammate` start only if that's inconclusive or a live run actually failed.
- **Record it once.** After a harness agent answers that line, append a dated note to that `<harness>-setup` skill's NOTES (via `save_memory`), e.g. *"✅ installed + verified on this instance <date> — use directly; only re-run setup if a run fails auth."* Future sessions then skip straight to using it. The same "verify once, note it ready, re-verify only on failure" pattern applies to other on-demand tools — see `toolbox`.

## Linked skills

| When you... | Read |
|---|---|
| Choose where a harness or heavy work runs (a paired computer, a server or this machine), take a seat, see what is running where | `machines` |
| Run a harness agent on the operator's own computer, PC, Mac or Linux server paired through Sidekick | `machines-sidekick` |
| Add a server, or run work on one over ssh | `machines-ssh` |
| Start a harness agent (Claude Code, Codex, Kimi Code, OpenCode, Gemini CLI, GitHub Copilot CLI), or make one | `acp-router` |
| Install / set up a harness (it isn't on this instance yet) | `claude-code-setup` / `codex-setup` / `copilot-setup` / `gemini-setup` / `kimi-setup` / `opencode-setup` / `antigravity-setup` |
| Connect the operator's own OpenCode Desktop app to Arc (models, MCP), not a harness Arc starts | `opencode-desktop-connect` |
| Want the Claude Code working method on Arc | `claudeish` |
| Want the Codex working method on Arc | `codexish` |
| Want the Gemini CLI working method on Arc | `geminish` |
| Want the house rules for writing code (checklist, sizes, avoiding hacks, tests) | `coding-best-practices` |
| Offload a slice to one background helper | `delegate` |
| Coordinate several agents on one build | `job-coordinator` |
| Ask the user to choose with a card no recipe is close to | `ui-cards` |

Prove the change by running it (compile / tests / launch the app) via `exec` or `cli_mirror` — verification is an action, not a skill to load.

## Do not

- **Silently grind a Tier 2 job through the general loop.** The user should hear the harness recommendation and choose, or, when they are away, hear which you chose and why.
- **Force a harness on the user.** It's a recommendation; "stay inline" is a valid choice — honour it.
- **Over-orchestrate a one-file fix.** Tier 1 stays inline; no harness, no ceremony.
- **Send coding work to a general chat agent when a `coder` agent is available.** Choose the specialist deliberately.
