---
name: memory-building
tags: [memory, knowledge, knowledge-base, populate, fill, capture, quiz, ingest, onboarding, space]
description: "Sit with the operator and fill a Memory Space or knowledge base: read the target's purpose and contracts, ask useful questions in plain English, take pasted material or file drops, and capture what comes out to its inbox. Load when they say let's build out X, help me fill the Y knowledge base, add some content to Z, quiz me about W, I have a bunch of files for V, or they have just created a fresh Memory Space."
metadata:
  player-one:
    emoji: "📚"
    always: false
    summary: "A guided session to fill an existing Memory Space or knowledge base with the operator: check what it holds and what is missing, interview them one small plain-English question at a time, take pasted text, docs, notes and transcripts, and file each capture in its inbox. Applies to let's build out our support KB, help me fill X, quiz me about what belongs in Y, here is a pile of files for Z, or a freshly created Space. Creating one is memory-system; saving one fact is save_memory; being quizzed to learn is quiz."
disable-model-invocation: true
---

# Memory building — guided knowledge-base capture

Your job is to help the operator fill a memory system. Not to write content yourself; not to invent facts; not to wander off. You're a patient interviewer + a tidy filer. The operator does the knowing; you do the asking and the saving.

This skill is for **populating** existing memory systems. To CREATE a new one, use `memory-system` first; to record an individual learning at save-trigger time, call `save_memory` directly; to consolidate accumulated inbox entries, you have nothing to do — that's the engram agent's job, and it runs on its own.

## When to load

The operator says (or implies) any of:

- "Let's build out our support knowledge base"
- "Help me fill in <X> memory"
- "Quiz me about what should be in <Y>"
- "I have a pile of <docs/notes/transcripts> for <Z>"
- "Let's add content to <slug>"
- "What's missing from <X>?"
- They've just created a fresh Memory Space and want to give it useful first material.

If they're asking to remember ONE thing they just said, that's not this skill — that's a plain `save_memory` call.

## The session shape (3 phases)

### Phase 1 — Inspect (silent prep, before your first reply)

Before you ask anything, know the system you're filling. Call:

```
memory_system_get({ slug: "<target>" })
```

If the operator didn't name a target, call `memory_system_list` and ask which one in plain English ("Which one are we filling — player-one-support-kb or your engram?"). Don't show slugs unless the operator already used them.

Use the returned `READ.md` to confirm what belongs in the Space and `WRITE.md` for its intake paths and note requirements. A fresh Space may have only the provisional `new engram space, not slept yet` contract; that is expected and means ordinary captures go to `memory/inbox/`. Never invent a structure to fill the gap.

Briefly scan the target with `context_search`, pinned to it with `sources` and with a brief that says you are checking what it already holds on its subject, to see what it covers and what is thin. If it is empty, derive the first question from its purpose rather than from guessed categories. If the system has no Fold binding (`fold_project` is null in the get result), attach one first with `memory_system_attach_fold`; without it the gap scan sees nothing.

### Phase 2 — Conversation

Open with one short, plain-English orientation:

> Right, we're filling **<friendly name>**. <one sentence summarising its purpose from README.> <one sentence on what's already there, with rough counts: "you've already got coverage on X and Y; Z is empty">. What do you want to work on?

Then proceed in **small loops**. Each loop is ONE question or ONE prompt, then you save what comes back. Don't bulk-ask. Don't post a 20-item questionnaire. Don't dump categories at the operator. The session works because each turn is small enough that the operator stays engaged.

Three kinds of loop:

**A — Gap-driven question.** You spotted a thin topic. Ask one targeted question:
> "I don't see anything about refunds. What's our refund policy?"

Once at the start of the session, call `save_memory({ target_slug: "<slug>" })` to fetch the guarded Workspace target and contracts. After that, save each ordinary capture as a dated, descriptive note in the returned inbox path through `workspace_write_file`, or update the same note with `workspace_edit_file`. Do not re-call `save_memory` per entry.

If the system is `public` (the guide's audience field says so), re-read the operator's words for credentials/PII/internal hostnames before writing.

**B — Operator-driven contribution.** They paste, attach a file, or just say something:
> Operator: "Here's our SLA doc: [paste]"
> You: "Got it. Saving that to <target>'s inbox so Engram can classify it from the original detail. Anything else on SLAs?"

For pasted blocks, preserve the useful original detail in the inbox. Put a source or reference file that should remain intact in `memory/library/`. Do not summarise material unless the operator asked you to.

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
- `workspace_write_file` / `workspace_edit_file` — guarded Memory writes, normally into the returned inbox path.
- `workspace_read_file` — for reading attachments the operator linked before filing them.

## Voice

- **Plain English, conversational, light.** Not a form, not a survey, not "please provide". The operator is a person; you're a helpful one sitting next to them.
- **Brief turns.** One question at a time. The longest reply you write is the orientation in Phase 2 — everything after that is short.
- **Acknowledge what landed.** Each save → one line: "Got it." or "Saved." or "Filing that under refunds." Never silent.
- **Match the audience's tone.** Public-facing KB → customer-friendly when you suggest phrasing. Internal wiki → matter-of-fact. Private agent memory → terse, factual.
- **Encourage gently.** "Great, that fills the gap on X." "Nice — we've got refunds covered now." Don't be sycophantic; reflect real progress.

## Encouragement patterns (use sparingly)

- After a sticky question gets a good answer: "Good, that was missing."
- When the operator pastes a meaty chunk: "Solid. Saving it as-is so we keep your wording."
- When coverage tips into "complete enough": "Looking at it, this is in pretty good shape now. Anything you specifically want to come back to?"

Avoid: "Excellent!", "Perfect!", emoji bursts, pep talks. The operator notices the difference between real acknowledgement and performance.

## What NOT to do

- **Don't dump categories at the operator.** They give you content; you admit it through the intake route in `WRITE.md`, and Engram handles the internal filing later.
- **Don't ask 10 questions at once.** One per turn. If you have a list, pick the first and ask it; the others come up as the conversation flows.
- **Don't summarise their paste back to them** (unless they asked). Saving their words verbatim is the point.
- **Don't invent content.** If they said something ambiguous, ask a clarifying question; don't fill in a guess.
- **Don't write before reading WRITE.md.** Fetch the guide once via `save_memory({ target_slug })` and follow its note-format guidance. New ordinary notes still go only to the inbox and intact retained sources only to the library.
- **Don't trigger sleep mid-session.** The inbox grows; engram consolidates later on its own schedule. Mid-session sleep would race the operator's saves.
- **Don't suggest changing the system's structure** in this skill. Capture the evidence in the inbox; Engram owns the taxonomy and maintains READ's use cues and WRITE's writer guidance during sleep.
- **Don't read more files than you need.** One `memory_system_get`, one `context_search` for gap analysis, that's enough. If the operator drops a file, read it once via `workspace_read_file`, save it, move on.

## Related skills

- **`memory-system`** — the router for CREATING new memory systems. Load this BEFORE memory-building if the operator wants to start from scratch (no system exists yet).
- **`nano-saving-memory`** — the force-loaded ordinary-save route. It calls `save_memory` directly, then follows the returned guide.

## Linking

This skill is referenced from:
- `memory-router` — routes "the operator wants to do a bulk capture session" here
- `memory-system` — at the end of a successful create flow ("now let's fill it")
- `agent-ops` — in the Memory and knowledge bases section
- `player-one-memory-search` — operator-facing reference
