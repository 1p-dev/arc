---
name: arc-coding-plan
description: "Experimental: arcs are not in production use yet. What a plan for code adds to arc-plan: what exists today read from a running install, every kind of data and state a screen will show, a real install with real data as the thing it is checked on, steps cut by area of code, and the review and the final check sized into the plan. Load beside arc-plan when the work being planned is code."
tier: deferred
tags: [arc, coding, plan, planning, code, repository, steps, real-data, screen, review, pack]
---

# Planning code in an arc

> **Experimental: arcs are not in production use yet.**

This adds what code needs to `arc-plan`; it changes none of it. Getting up to speed first is as `coding-best-practices` says.

- **The memory spaces the cover page names include each repository's the work touches,** and its planning repository's where it has one: they hold what the code does not say.
- **A section says what exists today, read from the real thing.** For each part of the result: what a running install with real data does now (works, partly, missing, wrong), where that code is, and whether you will reuse it, extend it or build new. Memory, code and docs say what was built and why; only the running install shows what it does.
- **For anything with a screen, "what they will have" names every view and control, and every kind of thing each will show,** including kinds that other work in progress will add, and its empty, full and failed states. A screen planned from the data at hand breaks on the kind nobody had in front of them.
- **"What it is checked on" is an install set up the way a real one is, with real data in it.** Where the work depends on an outside system, that system holding realistic data is step 1. A fixture, a sample or a mocked page is a test and never the check.
- **Cut the steps by area of code and name the area on each,** so the lead can send each to the worker that holds that area. Steps that touch the same code run in order, the rest side by side. What one step gives another (an interface, a stored shape) is written once, in the giver's section; where an architectural rule applies, check those shared shapes against it before coding starts so callers aren't forced into special cases. Before the plan adds an abstraction, special case or branch, check whether an existing path already does the job; a case for one provider or kind says why it is needed, since each one is another path to keep in step and the kind it was not written for is where it breaks.
- **Mark each step the operator's rules send to an independent review,** so the review is in the plan's size and not a surprise at the end.
- **The last step is the check itself, with a size of its own:** the finished work used on that install across every surface, picker or call path the ask's rule applies to, with live screenshots where UI is involved (owned by the Plan Owner on a big plan).

## Checklist

- [ ] Each repository's memory space is among those named on the cover page
- [ ] What exists today read from a running install, not only from memory and the code
- [ ] Every kind of data and every state its screens will show is listed
- [ ] The install and data it is checked on are ready, or are step 1
- [ ] Each step names its area of code
- [ ] The review and the final check are steps, each with a size
