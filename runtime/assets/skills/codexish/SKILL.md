---
name: codexish
description: "Work a coding task the way OpenAI Codex works, with Player One's tools: scope it tightly, decompose into verifiable steps, lean on durable repo guidance rather than re-prompting, set measurable done-criteria, verify with platform-tests and lint, and turn repeated work into a skill. Triggers: work like Codex, do this Codex-style, decompose and verify this change, automate this repeated coding chore."
metadata:
  player-one:
    emoji: "⌁"
    summary: "The Codex working method on Player One's tools: scope tightly, decompose into verifiable steps, keep durable guidance in files, set measurable done-criteria, verify with tests and lint. For an agent doing a coding task itself in its own loop; inline versus harness is coding-router's call; the Claude Code variant is claudeish."
tier: deferred
tags: [coding, engineering, codex, craft, verification, decomposition, skills]
---

# codexish

Codex's signature is relentless verification and durable structure: it does its best work when it can *prove* the change, when the task is broken into small reviewable steps, and when standing guidance lives in the repo instead of being retyped every session. This skill ports that method onto Player One. It does **not** re-teach you to code — it captures the working method and points each habit at the Player One tool that does the job here.

For *which* mechanism a coding request belongs to, that's `coding-router`'s call — read it first if you haven't.

## The method, mapped to Player One

**1. Scope the task before you touch anything.** Codex is only as good as the context it starts with. Pin down what "done" means, which files are in play, and the constraints — searching Fold first (`memory_search` / `context_search`, the platform's rule #1) to gather that context fast rather than guessing.

**2. Decompose into small, verifiable steps.** Break a complex task into focused pieces that can each be tested and reviewed, not one monolithic edit. Smaller steps mean tighter feedback and easier review. When the pieces are independent, run them as separate `delegate` helpers or a `job-coordinator` plan.

**3. Verify everything — it's the whole point.** Codex produces its best output when it can verify, so build the proof in: reproduce the issue first, run the tests, run lint and any pre-commit checks, validate the feature actually works (via `exec` / `cli_mirror`). A change you didn't run is a change you didn't finish. Report results with the real output.

**4. Durable guidance over repeated prompting.** Codex's AGENTS.md philosophy is that standing conventions belong in files the agent always reads, merged root-to-leaf with the closest file winning — not re-typed each turn. On Player One the durable layer is **engram** (the living memory) and **skills**: when you discover a convention worth keeping, write it where it persists (a dev-skill or `engram/inbox/`), don't bury it in one chat. Heed the workspace-memory cascade: a coding harness silently loads `AGENTS.md` (Codex) or `CLAUDE.md` (Claude Code) from the working dir up — stale ones cause wrong-task behaviour.

**5. Set a measurable goal and hold it.** Codex's "goal mode" treats a clear, measurable objective as both the starting prompt and the completion test. For long or unattended runs, start a suitable agent chat with `teammate(action:"start")` and give it that goal.

**6. Keep the main thread lean.** When context gets large the platform compacts it (summarise, discard). Help it: push heavy, noisy, or exploratory slices to a `delegate` helper so your own thread stays focused on the decision-making, and fold back only the result.

**7. Turn repeated work into a skill.** Codex converts recurring workflows into reusable automations. The Player One equivalent is the meta path: when a coding chore recurs, propose capturing it — `skill-router` → `skill-learning` to author it, or a flow if it's a strict repeatable process. Don't re-solve the same chore from scratch.

**8. Finish with a crisp summary.** Deliver a tight status: what changed, which files, what was verified, what's left — citing paths. For a backgrounded run, the completion handoff is your status channel; rewrite it in plain voice for the user.

## The harnesses behind this

For genuinely advanced work, the real Codex harness is one launch away through `acp-router` (`agentId: "codex"`), and `openai-codex` is a curated coding-specialist provider the router can assign. `coding-router` decides when to reach for each and makes sure the user is told.
