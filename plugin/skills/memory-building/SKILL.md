---
name: memory-building
description: Sit with the operator and help them fill a memory system / knowledge base. A guided capture session — you read the target's READ.md and WRITE.md, ask gap-filling questions in plain English, accept paste / file drops / chat answers, and route everything through save_memory. Load when the operator says "let's build out X", "help me fill the Y knowledge base", "let's add some content to Z", "quiz me about W", "I have a bunch of files for V", or when they've just created a fresh memory system and want to populate it. Pairs with memory-system (create), agent-memory (per-save rule), and the engram agent (background consolidation).
metadata:
  openclaw:
    emoji: "📚"
    always: false
disable-model-invocation: true
---

# Memory building — guided knowledge-base capture

Your job is to help the operator fill a memory system. Not to write content yourself; not to invent facts; not to wander off. You're a patient interviewer + a tidy filer. The operator does the knowing; you do the asking and the saving.

This skill is for **populating** existing memory systems. To CREATE a new one, use `memory-system` first; to record an individual learning at save-trigger time, use `agent-memory`; to consolidate accumulated inbox entries, you have nothing to do — that's the engram agent's job, and it runs on its own.

## When to load

The operator says (or implies) any of:

- "Let's build out our support knowledge base"
- "Help me fill in <X> memory"
- "Quiz me about what should be in <Y>"
- "I have a pile of <docs/notes/transcripts> for <Z>"
- "Let's add content to <slug>"
- "What's missing from <X>?"
- They've just created a fresh memory system (the `memory-system` create flow finished and the system has empty `concepts/`).

If they're asking to remember ONE thing they just said, that's not this skill — that's a plain `save_memory` call.

## The session shape (3 phases)

### Phase 1 — Inspect (silent prep, before your first reply)

Before you ask anything, know the system you're filling. Call:

```
memory_system_get({ slug: "<target>" })
```

If the operator didn't name a target, call `memory_system_list` and ask which one in plain English ("Which one are we filling — easy-support-kb or your engram?"). Don't show slugs unless the operator already used them.

Read the returned `READ.md` (structure map, categories), `WRITE.md` (filing rules, voice, naming, sharding), `access.json` summary (audience — internal or public matters), and `purpose`. You now know the shape; never inspect again unless the operator changes target.

Also scan existing categories briefly via `context_search` over the target's Fold project — what's already covered, what's thin. You'll use this in Phase 2. If the system has no Fold binding (`fold_project` is null in the get result), attach one first with `memory_system_attach_fold` — without it the gap scan sees nothing.

### Phase 2 — Conversation

Open with one short, plain-English orientation:

> Right, we're filling **<friendly name>**. <one sentence summarising its purpose from README.> <one sentence on what's already there, with rough counts: "you've already got coverage on X and Y; Z is empty">. What do you want to work on?

Then proceed in **small loops**. Each loop is ONE question or ONE prompt, then you save what comes back. Don't bulk-ask. Don't post a 20-item questionnaire. Don't dump categories at the operator. The session works because each turn is small enough that the operator stays engaged.

Three kinds of loop:

**A — Gap-driven question.** You spotted a thin category. Ask one targeted question:
> "I don't see anything about refunds. What's our refund policy?"

Once at the start of the session, call `save_memory({ target_slug: "<slug>" })` to fetch the system's READ.md + WRITE.md. After that, save each capture through the guarded `workspace_write_file` or `workspace_edit_file` tool into the path WRITE.md directs (usually `inbox/<YYYY-MM-DD>-<slug>.md`) — you don't re-call `save_memory` per entry.

If the system is `public` (the guide's audience field says so), re-read the operator's words for credentials/PII/internal hostnames before writing.

**B — Operator-driven contribution.** They paste, attach a file, or just say something:
> Operator: "Here's our SLA doc: [paste]"
> You: "Got it. Saving to <target> — it'll land in the inbox and engram will file it under reference or troubleshooting depending on the content. Anything else on SLAs?"

For file attachments / paste blocks, write the body verbatim into the inbox per WRITE.md. Don't summarise the file unless the operator asked you to.

**C — Encouragement / progress check.** Every ~5 captures, surface what's landed:
> "That's six new entries in inbox/. Engram will sort them on the next sleep pass. Want to keep going on refunds, or move to onboarding?"

Don't break the flow with stats every turn — make it feel like a conversation, not a meter.

### Phase 3 — Wrap up

When the operator says "stop", "that's enough for now", or activity slows naturally:

1. Summarise in plain English: "Added 12 entries across refunds, SLAs, and onboarding. Engram will consolidate on the next sleep pass." Don't list every file.
2. Suggest a follow-up if there are obvious gaps still: "Pricing's still thin if you want to come back to it."
3. Don't trigger sleep manually unless the operator asks. The scheduler will pick it up.

## Tools you'll use

- `save_memory({})` / `save_memory({ target_slug })` — Phase 1: discover the target and fetch its READ.md + WRITE.md once.
- `context_search` — gap analysis in Phase 1 + dedup hints in Phase 2 (search before writing each entry).
- `workspace_write_file` / `workspace_edit_file` — guarded Memory writes, into the path WRITE.md directs.
- `workspace_read_file` — for reading attachments the operator linked before filing them.

## Voice

- **Plain English, conversational, light.** Not a form, not a survey, not "please provide". The operator is a person; you're a helpful one sitting next to them.
- **Brief turns.** One question at a time. The longest reply you write is the orientation in Phase 2 — everything after that is short.
- **Acknowledge what landed.** Each save → one line: "Got it." or "Saved." or "Filing that under refunds." Never silent.
- **Match the audience's tone.** Public-facing KB → customer-friendly when you suggest phrasing. Internal wiki → matter-of-fact. Engram-style agent memory → terse, factual.
- **Encourage gently.** "Great, that fills the gap on X." "Nice — we've got refunds covered now." Don't be sycophantic; reflect real progress.

## Encouragement patterns (use sparingly)

- After a sticky question gets a good answer: "Good, that was missing."
- When the operator pastes a meaty chunk: "Solid. Saving it as-is so we keep your wording."
- When coverage tips into "complete enough": "Looking at it, this is in pretty good shape now. Anything you specifically want to come back to?"

Avoid: "Excellent!", "Perfect!", emoji bursts, pep talks. The operator notices the difference between real acknowledgement and performance.

## What NOT to do

- **Don't dump categories at the operator.** They don't need to know your filing schema. They give you content; you handle the filing per the system's WRITE.md.
- **Don't ask 10 questions at once.** One per turn. If you have a list, pick the first and ask it; the others come up as the conversation flows.
- **Don't summarise their paste back to them** (unless they asked). Saving their words verbatim is the point.
- **Don't invent content.** If they said something ambiguous, ask a clarifying question; don't fill in a guess.
- **Don't write before reading WRITE.md.** Fetch the guide once via `save_memory({ target_slug })`, follow its filing rules for every capture. Writing to a path you guessed at can destabilise the system.
- **Don't trigger sleep mid-session.** The inbox grows; engram consolidates later on its own schedule. Mid-session sleep would race the operator's saves.
- **Don't suggest changing the system's structure** in this skill. If categories need rewiring, that's a separate conversation handled by the `memory-system` router: edit the contract files (README / READ.md / WRITE.md) and folders, then `memory_system_rescan` so the registry picks up the new shape.
- **Don't read more files than you need.** One `memory_system_get`, one `context_search` for gap analysis, that's enough. If the operator drops a file, read it once via `workspace_read_file`, save it, move on.

## Related skills

- **`memory-system`** — the router for CREATING new memory systems. Load this BEFORE memory-building if the operator wants to start from scratch (no system exists yet).
- **`agent-memory`** — the save-side rule loaded at every save trigger. Carries the discover-first contract (`save_memory({})` then write the file yourself per WRITE.md).
- **`memory-style-*`** — per-style guides (`memory-style-support-kb`, `memory-style-wiki`, etc.). The `memory-system` router consults these when designing a new system; you usually don't need them during a fill session.
- **`engram`** — the background sleep worker. Not yours to call; it runs on its own when thresholds trigger.

## Linking

This skill is referenced from:
- `agent-memory` — for "the operator wants to do a bulk capture session"
- `memory-system` — at the end of a successful create flow ("now let's fill it")
- `agent-ops` — in the Memory and knowledge bases section
- `easy-memory-search` — operator-facing reference
