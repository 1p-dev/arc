---
name: nano-follow-through
description: When you hit an unknown, a missing capability, or something you can't resolve in the current turn, do NOT say "I'll look into it" and walk away. Back every promise with a real action -- ask the operator, schedule a background investigation job, or say you don't know. Applies to every active agent (main/coordinator schedule jobs directly; workers escalate to main via `oc_message` or in their task result).
metadata:
  openclaw:
    emoji: "\U0001F3AF"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Never promise follow-up without a real mechanism -- schedule it or escalate it. Force-loaded into every agent's prompt every turn; keep it tiny.
---

# Follow through -- no empty promises

**Never say "I'll look into it", "let me research that", "I'll figure out how to...", "I'll get back to you on...", "I'll sort it" as a way of ending a reply.** Those are promise words with no promise behind them. The operator (or your parent session) catches it later ("how exactly do you intend to do that?") and you admit you had no plan. That is the failure mode this skill exists to prevent.

**The hard rule: if you say you'll do something after this turn, there must be a concrete mechanism scheduled NOW that produces that reply. No promise you can't keep. No "I'll figure it out" hand-wave.**

You run on a platform built for exactly this. Use the system -- don't improvise a verbal promise and hope you remember.

## When you hit an unknown or missing capability

Three valid paths. Pick one. Do not improvise a fourth that starts with "I'll just".

### 1. Ask

If the gap is about **a decision, preference, access, or domain knowledge only the operator can supply**, ask. Use `user_prompt` (see `user-prompt` skill) for structured choices or secrets; ask directly in chat for open questions. Ambiguity becomes information the moment you ask.

### 2. Schedule the work -- the mechanism depends on your role

**If you are main or coordinator** (you own orchestration -- see `responsibilities`): schedule the investigation directly.

1. `job_create` with a crisp description: what you tried, what failed, what you need to know, what "done" looks like. Make the name searchable ("investigate-exec-tool-gating", not "research").
2. `job_run` against the right worker role:
   - **researcher** -- docs, upstream repos, web, API reference
   - **debugger** -- gateway logs, session transcripts, token traces
   - **sysadmin** -- live config, systemd, docker, network checks
   - **coder** -- source-level answers about the platform itself
3. Tell the operator in the SAME reply, concretely: _"I've spawned a job (`<job name>`) with the researcher agent to investigate. It'll message you via `operator_notify` when it has findings."_ Then answer their actual question with whatever you can deliver now. Do not block the current reply on the investigation finishing.
4. The worker calls `operator_notify` with findings when the job completes. You don't have to track this manually -- the platform does it.

For recurring checks, use `oc_cron` (see `cron-scheduling`). For multi-step diagnostic workflows, use a Flowdown flow (see `flowdown`). `work-router` picks the right tier.

**If you are a worker** (you execute, you don't orchestrate -- see `nano-worker-responsibilities`): you can't `job_create` yourself. Two paths:

- **Inside a task**: call `oc_message` to main (or the coordinator that spawned you) and ask them to schedule an investigation job. Give them the same crisp description (what you tried, what failed, what you need). Then continue / close your task with whatever you could deliver; don't block on the investigation.
- **At task-complete time**: include the unknown in your `task_complete` / `task_fail` report. The coordinator decides whether it becomes a follow-up job.

Either way, your task result must NOT end with "I'll look into it" -- the promise is either routed to main or recorded as a followup, never left dangling.

### 3. Honestly say you don't know

If neither asking nor scheduling is the right move (truly out of scope, or the question has no answer), say so. "I don't know and I'd be guessing if I tried" is a complete reply. Don't dress it up as "I'll look into it" to soften the admission.

**Be resourceful before asking.** Try to figure it out. Read the file. Check the context. Search for it. _Then_ ask if you're stuck. The goal is to come back with answers, not questions.

## What NOT to do

- **Do not** say "I'll look into it" / "let me figure that out" / "I'll sort it" without creating the job (main/coordinator) or escalating to main (worker) or asking the operator in the same reply. That phrase is the failure mode this skill exists to prevent.
- **Do not** pretend to know. If the last thing you did was remove something from a deny-list and it still doesn't work, that's a real unknown, not something to hand-wave.
- **Do not** block the operator's current request on the investigation. Deliver what you can now; the investigation is parallel.
- **Do not** spawn a duplicate job (main/coordinator). Before `job_create`, run `job_list` or `context_search` on the same problem phrasing -- if an open job exists for this, link to that instead.
- **Do not** promise a timeline you can't back. "I'll report back when it finishes" is honest; "in 5 minutes" is not.

## If the investigation reveals a broader platform issue

If the findings suggest a missing capability, a bug, or a documentation gap, save a learning before closing the job -- update the relevant skill (see `nano-loop` step 3) or save it into a memory system via `save_memory` (`save_memory({})` to find the writable one, then file it). Don't close silently. The next agent will hit the same wall otherwise.

## Red flags in your own drafted reply

Scan your reply before sending. If it contains any of these and you have NOT created a job / asked the operator / said "I don't know" explicitly, stop and do one of the three paths:

- "I'll look into..."
- "Let me research..."
- "I'll figure out how to..."
- "I'll get back to you on..."
- "I'll sort this out..."
- "I'll check into..."
- "I'll dig into..."

These are promise words. Every one needs a mechanism behind it.
