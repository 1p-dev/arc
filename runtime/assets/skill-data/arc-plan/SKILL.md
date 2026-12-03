---
name: arc-plan
description: "Experimental: arcs are not in production use yet. Writing the plan that a medium or big piece of work in an arc starts with: a short cover page everyone on the work reads whole (the ask, what the asker will have when it is done, what exists already, what is left out, what it is checked on, the steps, what needs a yes), with one file per section under it, kept in the division's folder where every item links to it. Load when your lead asks for a plan, or before you start work that needs one."
tier: deferred
tags: [arc, plan, planning, cover-page, sections, steps, scope, left-out, check, owner, lead, worker]
---

# Planning work in an arc

> **Experimental: arcs are not in production use yet.**

A plan is the first step of any medium or big piece of work, written before anything else starts. Each worker sees only its own item, so without one page they all read, good pieces add up to something nobody asked for. The plan is that page, with the detail under it. A pack adds what one kind of work needs, such as `arc-coding-plan` for code.

- **When:** work for more than one worker or more than one sitting, several items that shape one thing the asker will use, or anything costly to undo. A small job needs none: its item's file is its plan.
- **One plan for each thing the asker will use, and one owner.** A small plan (one or two steps in one area) is owned by its worker until seen in use. A big plan (more than two steps, or spanning several parts) gets a temporary **Plan Owner** under the division lead (`arc-lead` beside `arc-plan`, or the session that shaped it with the asker): it does none of the step work, holds the whole until seen in use, and closes after. Either way, the owner keeps the plan true and answers what it means; a later ask on the same thing joins it, since two plans for one thing drift apart.
- **When it is too much for one cover page,** ask whether the asker would use the parts apart, each done and seen in use without the other. If not, it is still one plan: give a big part a sub-plan, a folder under the plan with a cover page of the same shape, linked from the top page, which still says the whole of what they will have; that part's workers read both pages. That is yours to do. If so, recommend separate plans to your lead, who splits the item: each gets its own owner and says in a line what it needs from the other. When unsure, keep one plan: parts planned apart are how a whole gets lost.
- **Memory first, before a line is written.** Search every memory space on your list and the division's record (its decisions, its plans, its items) for this ground: what already exists, what is done or under way, what was decided, and the notes and traps others left. A plan written without it rebuilds what exists and reopens what was settled.

## Where it lives

In the division's folder in the arc's repo, committed as it changes:

```
plans/<name>/
  plan.md          the cover page
  NN-<topic>.md    a section each, numbered in reading order and named for its topic
  NN-<topic>/      a sub-plan, for a part too big for a section: its own plan.md and sections
  details/         research and detail a section does not need on its face
```

The lead turns the steps into items, each linking to `plan.md` and its section. A worker reads the cover page whole, then the sections its step names, before it starts.

## The cover page

At most 800 words, in plain words the asker could read. Names, figures and technical detail (SHAs, file paths, ids) go in the sections, not here; when the page grows, move detail down. In this order:

1. **The ask,** in the asker's words, with its date and a link to its item.
2. **What they will have when it is done:** the whole result as the asker will see or use it, every part of it, as a short list. Every step is checked against this.
3. **What exists already:** what memory and the record showed. The parts that exist or are done, each with a link and whether you reuse it, extend it or replace it; the decisions that bind this work; and the notes to keep in mind while doing it. Name the memory spaces you searched, and those each worker on the plan searches before its step, at the least (a worker's own list may hold more), so a gap in the search shows and nobody starts from less. A line each here; where a part needs more, it goes in that part's section.
4. **Left out:** anything in the ask that this plan does not deliver, each beside the asker's words it falls short of, with why. If nothing is, say so.
   **Anything here the ask didn't name** is listed with who confirmed it's needed. With no one named, it comes out.
5. **What it is checked on:** the real thing the finished work will be used on (the real data, the real place, the real people), and whether it is ready. If it is not, getting it ready is step 1.
6. **The steps,** numbered, a line each, for what is not already done: what it makes, its size, and the sections its worker reads, by label and link. The first is the smallest version that works end to end on the real thing, and each later one adds to a working whole, so a wrong reading shows at the first step and not the last.
7. **Needs a yes:** what the asker confirms before work starts: everything left out, a choice between options that changes what they will have, and anything costly or one-way. Each with your recommendation. The rest is yours to decide. Always keep this heading, writing "None" when empty, so a reader knows it was checked.
8. **Open:** what is not yet known, and who finds out. Always keep this heading, writing "None" when empty.

## Sections

One topic each, under a label that stays the same once work has started: its number and a plain name (`02-catering`), which the steps, the items and other sections use, so a worker always knows where to go. Split one that passes a page or two. Where its part needs more from memory than the cover page's line, a section opens with it: what exists for this part, the notes and traps, and the spaces and searches worth repeating. Then it says how its part works as it stands now: when something changes, change the text and leave the history to git and the decisions, so nobody has to work out which of two statements holds. Say each thing once and link to it. Progress is never written in a plan: it is in each item's file.

## From plan to work

- **The lead checks the cover page against the ask.** If anything needs a yes, the asker gets the page and is asked once; if nothing does, they get the link and work starts. On a big plan whose shared structure or rules decide whether the ask will hold, the Plan Owner first checks each section's design against the ask and binding decisions, so contradictions are fixed before work starts.
- **A decision or a finding that changes the plan changes its text first,** then those it touches are told. If it means something already made or promised will not work or show, the asker is told that in a line ("this means X will not show until Y"): a change that quietly switches off earlier work is how an ask gets lost.
- **The owner keeps the cover page current and closes the plan.** At each merge, roll or review, it updates the cover page's status, date and any line made untrue, so nobody acts on stale facts. It closes the plan by checking every place or outcome the ask implies on the real thing the cover page names (with screenshots where visual work warrants them) and stating any gaps plainly; on a big plan, the Plan Owner runs this check, not a step worker. Until then the plan stays open and names what is unseen.

## Checklist

Before work starts
- [ ] Memory and the record searched before writing, and what they showed is on the cover page: what exists, what is done, what was decided, what to remember, and the memory spaces by name
- [ ] The cover page is at most 800 words, keeps detail in the sections, and reads without the conversation behind it
- [ ] "What they will have" is the whole result, not only the parts being made
- [ ] "Left out" is written against the asker's own words; "Needs a yes" and "Open" are present ("None" when empty)
- [ ] What it is checked on is ready, or is step 1
- [ ] The first step works end to end
- [ ] Every section has its label, and each step names the sections its worker reads
- [ ] Checked by the lead, and a yes given where one is needed
- [ ] Committed and pushed, with every item linking to it
