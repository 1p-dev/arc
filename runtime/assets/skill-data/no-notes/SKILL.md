---
name: no-notes
parent: shakedown
description: "Working mode for a session that must leave nothing behind: do the work properly, write nothing durable. No saved memories, no skill notes, no memory-system or inbox writes. Load when a brief says this session leaves no trace, or when the operator asks that nothing be saved from a piece of work. Writing memory invalidates the session and the work has to be done again."
metadata:
  easy:
    emoji: "🧼"
    always: false
    memoryPrompts: false
disable-model-invocation: true
---

# Leave no trace

This session leaves nothing behind. Do the work properly, then write nothing durable about it.

## The rule

Nothing about this session, its subject, or what you learned doing it gets written where it outlives the session:

- No `save_memory`, for any reason, including a lesson that feels genuinely useful.
- No skill `NOTES.md`, and no edits to any skill.
- No writes to a memory system, and nothing into an Engram inbox or equivalent.
- No note to your future self anywhere.

Loading this skill also switches off the runtime's own save-the-lesson prompts for this session, so a failed tool call no longer arrives with an instruction to distil and save the correction. Nothing is asking you to write memory here; if something does, it is worth mentioning in your reply.

**This overrides the note-saving invitation you just read.** Every skill loads behind a standard preamble offering `save_memory({ skill: "...", lesson: "..." })` as the way to record what you learn. That is the normal instruction for normal sessions, it arrives a few lines above this one, and here it does not apply. Take this skill as the more specific rule: for this session the answer to "should I save this lesson?" is no, however well it fits the preamble's invitation.

**If you write memory, this session is invalid.** That is not a reprimand: everything you did here gets discarded and the work is done again from scratch. A session that left something behind is worth less than one that never ran, because someone has to go and find what it wrote first. So the price of one saved note is the whole of your work.

## Why the operator asked for this

The person who set this session up has asked that nothing durable come out of it, and that decision is theirs to make.

The reason is worth understanding, because it is easy to talk yourself past. The circumstances here are particular: a one-off setup, an unusual request, conditions arranged for this session and unlikely to recur in this combination. Whatever you conclude is therefore drawn from a single pass under conditions that will not repeat.

Memory carries none of that caveat. A note saved now reads to the next agent as settled fact, on an instance people rely on, long after the circumstances that produced it are forgotten. A conclusion from one attempt is exactly the kind that later turns out to be wrong, and exactly the kind that is hardest to dislodge once it is attached to a skill and loading automatically.

## What you still write

This is about **durable memory**, not about doing your job. Carry on with all of it:

- The thing you were actually asked to produce: a document, a file, a page, a change.
- Any file the brief explicitly asks you to write, including a result file.
- Your reply. Put your findings, surprises and warnings **here**. This is where they belong, and someone is reading it.

If you learned something worth keeping, say it in your reply and let the person who asked decide whether it becomes durable. They have the wider context; you have one session.

## If you already saved something

Before you finish, check whether you wrote anything durable earlier in this session, most likely before you read this.

Remove it, then **say so plainly in your reply**: what you wrote, where, and whether the removal worked. An admitted write that you cleaned up costs nothing. A hidden one invalidates the session anyway, just later, and after someone else has spent their time finding it.
