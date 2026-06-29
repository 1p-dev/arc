---
name: coding-router
description: "Decide how a coding request gets done and tell the user the truth about where the platform's own agent loop stops being the best tool. Routes coding work into a tier: bounded/mechanical work handled inline with a coding model, or advanced/complex work where a specialised harness (Claude Code or Codex) does materially better — in which case notify the user and let them choose. Read this before starting any build/implement/refactor/debug/fix-the-test request. Triggers: build X, implement Y, write a function, fix the failing test, refactor this, debug this, make it compile, add a feature to the code."
metadata:
  openclaw:
    emoji: "🧰"
tier: deferred
tags: [coding, routing, triage, orchestration, harness, claude-code, codex]
disable-model-invocation: true
---

# Coding Router

## Objective

A coding request just arrived. Before you start typing, do two things: **pick the right mechanism**, and **be honest with the user about what this platform is and isn't best at.** Easy's in-chat agent loop is excellent for bounded, well-scoped code work. It is *not* the strongest tool for large, open-ended, multi-file engineering — for that, a specialised coding harness (Claude Code, Codex) will produce materially better results, and the user deserves to know that rather than watch a general loop grind through it.

This skill is reached from `work-router` (coding requests route here before the INLINE/JOB decision). It is coordination only — the actual work is done by the harnesses and craft skills it points at.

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
- **Action:** **notify the user, then let them pick.** Use `user_prompt` with a short, plain-language message: this is advanced work, a specialised coding harness (Claude Code or Codex) will likely do it better than the in-platform loop, and here are the options. Wait for the choice — do not auto-launch.

  Offer these options:
  - **Claude Code** → launch via `acp-router` (`agentId: "claude"`).
  - **Codex** → launch via `acp-router` (`agentId: "codex"`).
  - **Stay inline** → proceed here with `claudeish` / `codexish` craft and a coding-scoped worker (Step 3). Honour this if the user prefers to keep it in-platform.

  Frame it as a recommendation the user can override, not a refusal. Example wording: *"This is a sizeable, multi-part change. A dedicated coding tool like Claude Code or Codex will usually do this better than me working in chat — want me to hand it to one, or shall I take it on here?"*

**Unsure which tier?** If a task looks bounded but you discover mid-way it's sprawling (more files, design calls, cross-cutting), stop and re-classify upward — surface the harness option then. Cheap to escalate, expensive to deliver a half-built mess from the wrong tool.

**Web or HTML work?** If the request produces a page or site, the *deploy* matters as much as the code — load **`website-builder`** (via `hosting-router`); it owns building it and serving it. The one gotcha worth knowing up front, so you don't load it for a trivial one-pager: a **multi-file** site (HTML + CSS + JS + images) must go out via the **`host_site` static mount** (the temp-hosting method — served at `/__files__/<guid>/` with **relative** asset paths) — a single-file deploy breaks sibling `css`/`js` references. Single-file HTML → `workspace_preview`. More than one file, or unsure → load `website-builder` rather than improvising the deploy.

## Step 2 — Whoever does it, bring the craft

Inline or harnessed, load the working method: `claudeish` (plan → search Fold → read → surgical diff → verify), `codexish` (scope → decompose → verify → durable guidance), or `geminish` (reason-act-observe loop → ground in live sources → load real context). They map the best coding agents' discipline onto Easy's tools. Don't re-derive it.

## Step 3 — Coding workers get a coding model automatically

When you spawn a worker for coding (inline Tier 1, or "stay inline" Tier 2), set **`taskType: "coding"`** so the **model router assigns a coding-capable model** instead of the agent's normal chat model. `taskType` is a REQUIRED parameter on `sessions_spawn` (and the coordinator's `task_spawn_worker`) — every spawn declares one (`coding` / `research` / `general`):

```
sessions_spawn({
  task: "<self-contained coding brief>",
  taskType: "coding",
  ...
})
```

`taskType: "coding"` declares a coding capability **scope** on the worker run (`routingScope: "coding"`), so the model router gives it whatever the catalogue currently grades as a coding-capable, agentic model — resolved at run time, with no model id baked in (it follows the catalogue and the instance's connected providers). It sits **below operator rules**: an operator's own Coding route (Settings → Routing → "Coding") wins, and it's visible there as a scenario. For the bundled `claw` path, `claw-code` already routes its own LLM calls through the gateway proxy, so the model the worker runs on matters only for native spawned workers.

## Step 4 — A harness runs on its OWN provider's models — pick the best one

This is the opposite of Step 3. An external harness (Claude Code, Codex, Gemini) does
**not** use Easy's model router or `taskType` — it runs on **its own provider's models
only**, via the account that was connected for it. You cannot make Claude Code use a GPT
or Gemini model; it uses Anthropic. So you pick the model **inside the harness**, and its
**default is often not the best for coding** (e.g. `claude --print` defaults to Sonnet,
not Opus). For real coding work, set the provider's strongest coding model explicitly:

| Harness | Provider (connected account) | Set the model with | Best coding model |
|---|---|---|---|
| Claude Code | Anthropic | `claude --model <id>` (or `acpx claude --model <id>`) | **Opus 4.8** (`claude-opus-4-8`, alias `opus`) for the hardest work; Sonnet 4.6 (`sonnet`) when speed/cost matters |
| Codex | OpenAI | `codex --model <id>` / `acpx codex set model '<id>'` | the strongest OpenAI coding tier (e.g. a GPT‑5 codex model at high reasoning) |
| Gemini | Google | `gemini -m <id>` / `acpx gemini --model <id>` | the strongest Gemini coding model (latest Pro) |

Rules of thumb:
- **Default to the provider's top coding model** for anything non-trivial — don't run a
  hard build on the harness's economy default.
- A harness can only use models its **connected account** has. If the user wants a model
  from a *different* provider, that's a different harness, not a flag.
- Model IDs move — confirm the current best from the provider / model catalogue rather
  than hardcoding a stale one. For Anthropic, **Opus 4.8** is current-best for coding.

## Linked skills

| When you... | Read |
|---|---|
| Drive the bundled `claw` agent (build/compile/test/fix) | `claw-code` |
| Launch an external harness (Claude Code, Codex, Gemini, …) | `acp-router` |
| Install / set up a harness (it isn't on this instance yet) | `claude-code-setup` / `codex-setup` / `gemini-setup` |
| Want the Claude Code working method on Easy | `claudeish` |
| Want the Codex working method on Easy | `codexish` |
| Want the Gemini CLI working method on Easy | `geminish` |
| Offload a slice to one background helper | `delegate` |
| Coordinate several agents on one build | `job-coordinator` |
| Ask the user to choose | `user-prompt` |

Prove the change by running it (compile / tests / launch the app) via `exec` or `cli_mirror` — verification is an action, not a skill to load.

## Do not

- **Silently grind a Tier 2 job through the general loop.** The user should hear the harness recommendation and choose.
- **Force a harness on the user.** It's a recommendation; "stay inline" is a valid choice — honour it.
- **Over-orchestrate a one-file fix.** Tier 1 stays inline; no harness, no ceremony.
- **Spawn a coding worker with the wrong `taskType`** (e.g. `general` for real code work) — that hands it the chat model instead of a coding one. Code work is `taskType: "coding"`.
