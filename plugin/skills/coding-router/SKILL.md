---
name: coding-router
description: "Decide how a coding request gets done and tell the user where the platform's own agent loop stops being the best tool. Routes bounded or mechanical coding to an inline coding agent and advanced or complex work towards a specialised harness such as Claude Code or Codex, with an operator choice. Read this before starting any build, implement, refactor, debug, or fix-the-test request."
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

This skill is reached directly from `nano-common-router`. It owns the coding mechanism choice; the actual work is done by the coding agent, harnesses, and craft skills it points at.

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
- **Action:** **notify the user, then let them pick.** Use `user_prompt` with a short, plain-language message: this is advanced work, a specialised coding harness (Claude Code or Codex) will likely do it better than the in-platform loop, and here are the options. Wait for the choice — do not auto-launch.

  Offer these options:
  - **Claude Code** → launch via `acp-router` (`agentId: "claude"`).
  - **Codex** → launch via `acp-router` (`agentId: "codex"`).
  - **Stay inline** → proceed here with `claudeish` / `codexish` craft and a coding-scoped worker (Step 3). Honour this if the user prefers to keep it in-platform.

  Frame it as a recommendation the user can override, not a refusal. Example wording: *"This is a sizeable, multi-part change. A dedicated coding tool like Claude Code or Codex will usually do this better than me working in chat — want me to hand it to one, or shall I take it on here?"*

**Unsure which tier?** If a task looks bounded but you discover mid-way it's sprawling (more files, design calls, cross-cutting), stop and re-classify upward — surface the harness option then. Cheap to escalate, expensive to deliver a half-built mess from the wrong tool.

**Web or HTML output? Inspect the SHAPE before you preview — the wrong method breaks it.** After any coding work (especially a harness build) produces web output, look at what was actually created, then pick the method by shape:

- **Single self-contained HTML file** (no sibling references) → `workspace_preview`.
- **Multi-file static app** (an `index.html` *plus* sibling CSS/JS/images/fonts, or multiple pages) → **`host_site`** on the *folder* (static mount, served at `/__files__/<guid>/` with **relative** asset paths), then `preview_url`. **Never `workspace_preview` for HTML that references sibling files** — it serves that one file alone, so the CSS/JS/assets all 404 (the common failure).
- **Framework / needs a build or dev server** (Vite, Next, anything with a running server) → `host_site` `host-app` (or a dev server) + `preview_url`.

For anything beyond a one-file preview, load **`website-builder`** (via `hosting-router`) — it owns building + serving + the temp-vs-permanent decision. Don't improvise the deploy.

## Step 2 — Whoever does it, bring the craft

Inline or harnessed, load the working method: `claudeish` (plan → search Fold → read → surgical diff → verify), `codexish` (scope → decompose → verify → durable guidance), or `geminish` (reason-act-observe loop → ground in live sources → load real context). They map the best coding agents' discipline onto Easy's tools. Don't re-derive it.

## Step 3 — Send coding work to a coding agent

For inline Tier 1, or "stay inline" Tier 2, start a chat with the `coder` agent through the canonical teammate transport. Give it a self-contained brief. The gateway attaches the authoritative sender route as typed metadata outside the message text, so never copy a return or callback session key into the brief:

```
teammate({
  action: "start",
  agentId: "coder",
  message: "<self-contained coding brief>"
})
```

`teammate` returns immediately with the new canonical `sessionKey` and a cosmetic `replyId`. The recipient sends its result to the incoming typed `fromSessionKey`; `replyId` and `replyTo` are cosmetic correlation only. Delivery uses the durable input queue: an idle recipient starts a turn, and later sends to an active recipient steer that turn. The reply is never inferred from the worker's final assistant text.

For a persisted job task, use the coordinator's atomic `task_spawn_worker` path instead. It owns task claim, worker creation and lifecycle delivery; do not replace it with a generic teammate chat.

## Step 4 — A harness runs on its OWN provider's models — the platform now picks it for you

This is the opposite of Step 3. An external harness (Claude Code, Codex, Gemini) does
**not** use Easy's model router or `taskType` for its turns — it runs on **its own
provider's models only**, via the connected account. You cannot make Claude Code use a GPT
or Gemini model. And its built-in default is often wrong for coding (e.g. acpx's codex
default is a `gpt-*-codex` variant that ChatGPT-subscription accounts *reject*).

**On the OpenClaw ACP runtime path (`sessions_spawn runtime:"acp"` — the default in
`acp-router`), the gateway now resolves and injects the harness model automatically. You do
NOT pass `--model`.** It picks (see `config-routing` → "Coding-harness model selection"):

- the **catalogue's recommended coding model** for the harness's provider, for subscription-billed harnesses (Claude Code, Codex), translated to the harness's own ID (a bare Codex model ID plus a separate high-reasoning option, or Claude `opus`);
- **a per-token harness (Gemini) gets no silent default** — an operator must route
  `scope=harness:gemini` to opt into the spend;
- an **operator override** via a `scope=harness:<name>` routing rule always wins;
- if the harness rejects the id, it falls back to the harness's own default (best-effort).

So for the normal ACP path: **just spawn it** — don't hardcode or set a model.

**Only on the direct `acpx` CLI path** (telephone-game driving, no gateway control plane) do
you pick the model yourself. Even then **never hardcode an id** — read the catalogue
(`models.list`), take the harness provider's **recommended + coding** model (flagship-first,
graded), and pass it: `acpx claude --model <id>` / `acpx codex --model <id>` /
`acpx gemini --model <id>`. A harness can only use models its **connected account** has.
Do not encode Codex reasoning effort in the model ID; current adapters expose it as a separate session option.

## Harness setup is one-time — record it ready, don't re-run it

A harness's setup **persists per instance**: the CLI (in the tools directory shown in the system prompt), the acpx
config, and the projected/injected credential all survive restarts and image rolls. So once
a harness is installed and verified, do NOT re-run the whole install + smoke test every
session:

- **Check first.** When you load a `<harness>-setup` skill, read its **NOTES** — if it
  records the harness as set up + verified on this instance, use the harness directly.
- **Cheap re-confirm only if unsure.** `oc_acpx_setup({agent})` reports
  `acpxPresent / cliInstalled / authConnected / provisioned` with **no model call** — trust
  that. Run the billed `oc_acp_test` only if that's inconclusive or a live run actually failed.
- **Record it once.** After a green `oc_acp_test`, append a dated note to that
  `<harness>-setup` skill's NOTES (via `save_memory`), e.g. *"✅ installed + verified on this
  instance <date> — use directly; only re-run setup if a run fails auth."* Future sessions
  then skip straight to using it. The same "verify once, note it ready, re-verify only on
  failure" pattern applies to other on-demand tools — see `toolbox`.

## Linked skills

| When you... | Read |
|---|---|
| Drive the bundled `claw` agent (build/compile/test/fix) | `claw-code` |
| Launch an external harness (Claude Code, Codex, Gemini, …) | `acp-router` |
| Install / set up a harness (it isn't on this instance yet) | `claude-code-setup` / `codex-setup` / `gemini-setup` / `kimi-setup` / `opencode-setup` |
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
- **Send coding work to a general chat agent when a `coder` agent is available.** Choose the specialist deliberately.
