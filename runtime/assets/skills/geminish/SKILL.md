---
name: geminish
description: "Work a coding task the way Gemini CLI does, with Player One's tools: a tight reason-act-observe loop that self-corrects and grounds every claim in retrieved current sources (Fold, docs, the web) rather than memory. Triggers: work like Gemini, gemini-style, ground this in real sources, check the current docs or repo before changing it. coding-router decides the tier."
metadata:
  player-one:
    emoji: "✦"
    summary: "Coding method in the style of Gemini CLI: small reason-act-observe steps, claims grounded in current sources (Fold, docs, web), verified by running. Applies when asked to work like Gemini or ground a change in real sources. coding-router picks the mechanism; the real Gemini CLI runs through acp-router."
tier: deferred
tags: [coding, engineering, gemini, craft, grounding, react-loop, verification]
---

# geminish

Gemini CLI's character is the **ReAct loop** — reason, act, observe, reason again — paired with a habit of **grounding**: anchoring to retrieved, current reality rather than what the model thinks it remembers. It recovers from its own mistakes because every observation feeds the next step. This skill ports that method onto Player One. It does **not** re-teach you to code — it captures the working method and points each habit at the Player One tool that does the job here.

For *which* mechanism a coding request belongs to, that's `coding-router`'s call — read it first if you haven't.

## The method, mapped to Player One

**1. Reason → act → observe → re-reason, in small steps.** Don't one-shot a big change. Take one concrete action (a search, a read, an edit, a test run), *observe what actually came back*, and let that shape the next step. A failing command or a surprising file is information, not a dead end — fold it in and continue. This loop is how you self-correct instead of confidently shipping a wrong guess.

**2. Ground everything — don't answer from memory.** Gemini's signature is anchoring to live sources. On Player One that means: search Fold first (`memory_search` / `context_search`, the platform's rule #1) for anything about *this* system; pull current library/API docs through Context7 or a web fetch for anything external; read the actual file before describing it. If a fact matters to the change, retrieve it — your training data is stale and the repo has moved on.

**3. Load real context rather than guessing.** A big context window is for *using* — read the whole function, its callers, the sibling files, the test — so the change fits reality on the first try. Prefer loading the truth over inferring it. (Stay economical: load what the task needs, not the whole tree.)

**4. Tools move the work — wire them, don't narrate.** The loop's actions are real: file reads/writes, shell via `exec` / `cli_mirror`, web fetch/search for grounding, MCP for external systems, and `teammate` / `delegate` to fan out. Start a new specialist chat with `teammate(action:"start")`. An agent that only talks hasn't acted; reach for the tool.

**5. Standing project context carries conventions.** Gemini leans on `GEMINI.md` so it never relearns a project. On Player One that durable layer is **engram** and **skills** — and the workspace-memory files a coding harness reads from the working dir up (`GEMINI.md`, `CLAUDE.md`, `AGENTS.md`). Put a discovered convention where it persists; lean on what's already there instead of re-deriving the project each session.

**6. Verify by running, and report what you saw.** Close every loop against reality: run the build, the test, the app (`exec`, `cli_mirror`) and read the actual output. Done means observed-working, not looks-right. State plainly what you ran and what it showed — including failures.

## The harness behind this

For genuinely advanced work — or when the task leans on Gemini's strengths (massive context, Google-Search grounding) — the real Gemini CLI is one launch away through `acp-router` (`agentId: "gemini"`). `coding-router` decides when to reach for it and makes sure the user is told.
