---
name: inbox-writing
description: "How to write in the operator's inbox with the questions tool: when something earns an entry, when it is information only, and when to send nothing; how to write its title, one-liner, description, body and choices; priority, urgency, tags and the reply target; keeping your own entry current and closing it; and what to do when the operator pushes back on one (dismisses, rejects or asks for changes). Load it before you write an entry: the tool checks that you have. Its notes for each project hold the lessons from that push-back."
tier: deferred
tags: [inbox, entry, entries, questions, operator, ask, inform, decision, choices, notify, information, priority, urgency, tags, reply-target, dismiss, push-back, too-much, flooding, writing]
metadata:
  player-one:
    emoji: "📥"
---

# Writing in the inbox

The operator's inbox holds everything that needs them, from every agent and project. They are not in your work: they don't see your chats with other agents, they have a thousand other things going on, and they read your entry among many others, often on a phone. So write few, and write each one so it can be understood and acted on from the entry alone. Not flooding them is the most important thing.

## Before you write

- **Look it up first.** Check their decisions, the record and their recent words, in your chat and the project's, for an answer. Never ask what they have already answered, or a choice their own words settle: act on it.
- **What they state is the decision.** Never ask them to confirm what they just said. Never ask them to approve screens or steps that only carry out a decision of theirs: show them in your next report and carry on. Check a lead's "please confirm with the operator" against their decisions in the same way before it becomes an entry.

## Whether to write

- **An entry** is for something only the operator can decide or do, that their rules, decisions and earlier words don't already settle. A small call you can undo, with no spend and nothing new sent to an outsider, is yours: make it, and say so where you next report (a reply, a result, the journal).
- **Information only** (`inform`) is for what they asked to hear, or would want to know unprompted: a report they asked for, a result they are waiting on, a report on a significant piece of work that is completed, a change to a choice in front of them. What they have already read in the chat needs none. Use it sparingly.
- **No entry** for progress, or a start or a finish they didn't ask about. Something that can wait for a report you send anyway goes in that report.
- **Asked live:** when you ask them something live in the chat, file it at the same moment with `hold`. If they answer there, settle it with `answered_here` in their words; if they don't, it reaches their inbox by itself.

## Writing it

- **Write for someone who isn't in the work.** Name things as they would, taken from the item's own record, never from memory. Never name a fix, a change number, a branch or an internal step as if they know it. Say in plain words what is wrong, what changes for them, and why. No internal ids or file paths.
- **Title** (`question`): one line, naming things as they do: the question, or for information, what happened.
- **One-liner** (`tagline`): it is the text of any notification, so it must make sense alone: what it is, and what is needed from them, if anything. With none, the title is used, so then the title must stand alone.
- **Description** (`context`): one to three short lines. Say which part of the work it is, what is going on, and what or who it affects. For a question, also say what happens if nobody answers. A link to what they must read or open goes on its own line, so they can act from any device.
- **Body** (`body`), optional: the entry opens with the description. When that is enough, write no body. Add one only for important information the description can't carry, and show it the best way: a visualisation, a card made with `ui_show`, images, files or your own page, written as you would in chat. When an entry is about a thing, put the thing in the body itself: the message to be sent as a quote, the document as its workspace link, the picture as an image, so the operator sees what they're deciding without opening anything. It carries on from the description and never repeats it. Final choices go in options, never as buttons in the body, so there is one place to answer. Revise it with `update`, or a card with `ui_update`.
- **Choices**: none on information, or when the answer is their own words; else yes or no, or a few options with short labels in their terms. Each option's `effect` says in a line what picking it will do. Give each option an `icon` from the app's own icon set that shows what it does at a glance (a rocket to ship, a check to confirm, an eye-off to ignore, and so on): any icon in the set fits, so choose for the choice in front of you. Leave it out only when nothing fits. When a choice needs to stand out, give it a `colour` too, such as red for something important or that can't be undone, or green for the safe way forward. Use colour only where it helps them see the difference, never on every button. Put your recommendation, when you have one, in `recommendation`, so one press settles it. **When the recommendation would replace or drop an earlier choice of theirs, the description names that choice and says what it gives up.**
- **More detail:** keep the entry short. A question from your chat has an **Explain more** button, so add no button of your own for this. When they press it, rewrite the entry with the full information (`update`, the body in proper markdown: headings, lists, links) and keep it open: it settles nothing.
- **Deadline** (`expiresInMinutes`): when the answer stops being useful. With none, a question lapses after a day. Either way its reply target is told when it lapses: then do what the description said would happen.

```
question: Ship tonight's beta with the new Apps page?
tagline: The beta is ready and ships tonight only with your yes
priority: normal
options: Ship it (effect: it goes out at 22:00), Hold it (effect: it waits for tomorrow's release)
recommendation: Ship it
context:
Arc releases: the Apps page now opens apps your agents make, not only Arc's own.
It reaches every install on Beta.
With no answer by 22:00, it waits for tomorrow's release.
https://example.com/changes/42
```

## Priority and urgency

- **Priority** orders their list; give every entry one. `high`: something is lost, or other people are held up, until they act. `normal`: most entries; the work waits, but nothing is lost. `low`: whenever they get to it; nothing waits on it. Judge it against everything else in their inbox, not your own work, where your entry always looks high.
- **Urgency** decides whether it interrupts them: Normal or Low for almost everything. **Urgent is a last resort.** It may interrupt their day and stop what they are working on, and their own notifications may even wake them up. Weigh it carefully: use it only when waiting would cause real harm that their attention now prevents, and give its one-line reason, which they see. If you are not sure, it is not urgent: leave urgency Normal and give it `high` priority instead.

## Tags and reply target

- **Tags:** Arc adds the project, source and kind. Add one tag for the thing inside the project the entry is about (an event, a release, a client), as a short lowercase slug, the same each time, so their entries about it group. With no such thing, add none.
- **Reply target** (`replyTo`): where the operator's conversation about the entry, and its outcome, go. It is this chat unless another session of yours (the same agent), above or below this one in your tree, will act on the answer and will still be there to: they are talking to the agent that wrote to them.

## Keeping it current

- **One entry per thing.** When the ask itself changes, `update` your entry: it moves to the top as the same entry. When only the facts behind it change, update it quietly where it is, and never raise it again with more and more detail. A quiet update changes only the body or its cards; a changed title, one-liner, description, reason, choices, recommendation, priority, urgency or deadline moves it to the top and marks it unread. `replace` is for a different question. After a compaction, `list` shows your open entries. An entry already settled stays settled; write a new one only if it still needs them.
- **Settled elsewhere:** when the operator answers in your chat, or the entry no longer holds, `close` it with a line saying what was decided or why, so it never waits on them twice. An answer given on the entry itself settles it.
- **Reading their answer:** an answer that doesn't name one of the options, such as a plain "yes" to an A-or-B question, is not a pick. Ask which, in one line, before you act on it or write it down.
- **Their replies** in its conversation reach you as turns of their own, each carrying the entry (a press of Explain more means "rewrite it in full", as above). Answer in that turn, in plain words: what you write there is what they see in the entry. When the answer can be shown (figures, a comparison, a plan, a draft, a picture), show it there as you would in chat, with a card or an image, rather than describing it. A question is not an answer, so the entry stays open.
- **New work out of the talk** goes on in your own chat, not the entry's: say so in the entry with a link to that chat, and `close` the entry once its ask is settled.

## When they push back

A dismissal (unless its reason says otherwise), a rejected entry, "less of this" in any words, or a change they ask for in how you write to them, means the entry didn't serve them. Don't send it again as it stands; where work waited on it, carry on as the entry said would happen with no answer. Then learn from it once, where every later entry will be shaped by it:

- **Where it goes:** in an arc, a lead (or the operator's chat) writes it into its own directive, or its division's for the workers under it. A worker pins it to itself with `pins`, so it holds at once and through compaction, and tells its lead in one line; the lead adds it to the directive when it holds beyond that worker. Outside an arc, it goes in this skill's notes for the project, `save_memory({ skill: "inbox-writing", scope: "project", lesson: "..." })`, with `scope` left out when your chat has no project.
- **Find the spirit, not the instance.** Read their reply for what it really says. How could you serve them better? Were you bothering them with something small? What do they mean by "silly" here: something they had already decided, something you could have settled yourself, or something they didn't need to know at all? Write the lesson so it covers that, not just this one entry ("Steps that only carry out their own decision are shown in the next report, never asked", not "Don't ask about the Gemini screens").
- **Don't flood it.** Read the older notes first. When one already covers the spirit, sharpen it; when one now reads wrong, change it; add a line only when nothing covers it. Every agent reads these before it writes (and an arc directive on every turn), so they stay few and short.
