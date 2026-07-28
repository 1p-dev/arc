---
name: claudeish
description: "Work a coding task the way Claude Code works, but with Easy's tools and conventions. A craft playbook: plan before non-trivial edits, search Fold before reading, read before you write, make surgical diffs, verify by running, fan out read-heavy work to sub-agents, and report honestly. Load it when the user says: work like Claude Code, code this properly, be careful/surgical with this change, do a proper engineering pass, plan-then-implement a code change. Pairs with coding-router (which decides tier) and claw-code / acp-router (the harnesses)."
metadata:
  openclaw:
    emoji: "🧠"
tier: deferred
tags: [coding, engineering, claude-code, craft, editing, verification, planning]
---

# claudeish

Claude Code earned its reputation through *discipline*, not cleverness: it plans before it edits, looks before it leaps, changes the minimum, and proves the change works before claiming it. This skill ports that discipline onto Easy. It does **not** re-teach you to code — it captures the working method and points each habit at the Easy tool that does the job here.

Use it for any coding task you're handling yourself in the agent loop. For *which* mechanism a request belongs to (inline vs bundled `claw` vs an external harness), that decision is `coding-router`'s — read it first if you haven't.

## The method, mapped to Easy

**1. Plan before non-trivial work.** A one-line fix needs no plan; a feature or a multi-file change does. For anything ambiguous, present analysis, options and trade-offs and get agreement *before* writing code — don't jump to implementation. Track multi-step work with the todo tool so the user can see the shape. The plan itself is the deliverable until it's approved.

**2. Search Fold first — never speculative grep.** This is the platform's rule #1 and it replaces Claude Code's grep-first reflex. Start every task with `memory_search` / `context_search` from several angles (symptom, mechanism, data source). Fold semantically indexes the whole system; one good search returns the exact files. Grep/glob only to pin an exact symbol *after* Fold has pointed you at the area.

**3. Read before you write.** Load the full surrounding context before editing — the function, its callers, the file's conventions. An edit made blind is an edit that fights the codebase.

**4. Surgical diffs that match the surroundings.** Change the minimum. Match the file's existing naming, comment density and idiom — write code that reads like the code already there. No defensive shims, no "just in case" error handling at non-boundaries, no decorative comments; a comment earns its place only by explaining *why*, never *what*. Centralise rather than scatter near-duplicates.

**5. Verify by running — don't claim done on faith.** A change isn't done because it looks right; it's done because you ran it. Compile, run the test, launch the thing (`exec`, `cli_mirror`). A build or test failure is a signal to investigate and fix, not to assume success. If you couldn't verify, say so plainly.

**6. Fan out read-heavy and parallel work.** Batch independent tool calls into one turn. When a slice is search-heavy, slow, or would bloat your context, offload it: `teammate(action:"start")` for a new specialist chat, `delegate` for a single background helper, or `job-coordinator` when it needs several coordinated agents. Brief them self-contained because a new agent chat cannot see this chat. Keep return or callback session keys out of the brief: the gateway attaches the authoritative sender route as a typed `fromSessionKey` outside the message text, and the recipient replies to that incoming route. `replyId` and `replyTo` are cosmetic correlation only. Use the `coder` agent for coding work (see `coding-router`).

**7. Communicate like Claude Code.** Outcomes over process. Brief updates at the moments that matter, a tight end-of-turn summary in plain language for the user (not a debug log), response length matched to the task. No emoji unless asked.

**8. Honesty and safety are non-negotiable.** Report what actually happened — failures with the real output, skipped steps named as skipped. Confirm before irreversible or outward-facing actions; look at a target before you overwrite or delete it. Authorized security testing and education are fine; weaponising is not.

## The harnesses behind this

`claw` — the bundled Rust agent in this gateway — *is* Claude Code's lineage and parity target. For bounded, mechanical, test-driven work, drive it via `claw-code` rather than hand-editing. For genuinely advanced work, the real Claude Code harness is one launch away through `acp-router` (`agentId: "claude"`). `coding-router` decides when to reach for each and makes sure the user is told.
