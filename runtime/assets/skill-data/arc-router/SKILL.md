---
name: arc-router
description: "Experimental: arcs are not in production use yet. What an arc is, in full: a way to run long-running, heavy work across several divisions from one chat, built on memory and light sessions. Why, its shape, how work moves end to end, rounds, the record and memory, what the operator decides, how an arc grows, and which skill each role loads. Read to understand arcs or to explain one; setting one up is arc-setup."
tier: deferred
tags: [arc, arcs, what-is, organisation, divisions, leads, workers, rounds, memory, context, record, long-running]
disable-model-invocation: true
---

# Arcs

> **Experimental: arcs are not in production use yet.** Use one only where the operator asked for it. Never suggest one, or turn other work into one, on your own.

An arc runs long-running, heavy work across several divisions, from one chat the operator talks to. The operator says what they want; the arc works out who does it, keeps it on track for weeks or months, and brings back only what needs them.

Anything else, a question, a single project, a short burst of work, stays an ordinary chat with its own helpers: an arc's form costs more than it saves there.

*A lead is still called "manager" in some of Arc's tools and pages, such as `manager_respond`: it means the same.*

## Why it works this way

Every session starts knowing nothing. Its context is short-term memory: it fills, it is cut back at each compaction, and as it fills the session loses its thread. A single chat doing heavy work for weeks forgets what was asked, repeats questions, and drifts. An arc answers that in three ways:

- **Sessions that hold intent stay light,** so their context lasts: they keep what people want and why, never the work.
- **Sessions that do the work are kept long,** so the context they build is reused, not rebuilt every time.
- **Whatever must last is written down,** in the record and in memory, so any session can pick up from there.

Intent is what people want and why, in their own words: what is asked, what done looks like, what was decided. The how (the way it gets done) belongs to whoever does the work, unless the asker said how; then that travels with the ask.

## The shape

- **The operator's chat** (`arc-operator-chat`): the one session the operator talks to. It holds their intent across every division, sends each ask to the lead that owns it, writes down their decisions, and brings them only what needs them.
- **A division** is a part of the work that runs side by side with others and keeps its own list and memory: a product, a client, an event. An arc has one or many. Each has one lead.
- **A lead** (`arc-lead`): holds its division's intent (its goal, list and decisions), groups its work into named rounds, checks each ask is clear, hands it to the worker that already knows that ground, and checks the work when the worker checks in. It never decides how, does no work, and settles what it can.
- **Workers** (`arc-worker`): long-lived sessions of any kind, a coding harness included, that do the work end to end, the how included. They get up to speed from memory first, review their own work, update the record and save what they learned.

**A fractal.** Every level is a copy of the one above: a division that grows too big for one lead becomes divisions of its own, each with a lead, its own goal and its own list, and its lead holds them as the operator's chat holds it. A lead may also start a temporary sub-lead as Plan Owner for a big multi-step plan (`arc-plan`), reusing the division's workers and closing once seen in use. Add a level only when one lead can no longer hold its part: each level is one more hop for every decision.

**Read as orders are read.** Information runs from intent to detail: the goal, the list, then each item and its work. Each level links down to the level below and never copies it, and each session reads only as deep as its job needs.

## How work moves

An example: an events company runs an arc with a division for each of its three big events this year, and one for its suppliers.

1. The operator tells their chat: "For the Valletta gala, find a venue for 200 guests in March, under €10,000. Ask the three hotels we used last year first."
2. The chat sends it to the gala's lead, in the operator's words.
3. The lead checks it is clear (what, why, done when), puts it on the gala's list in the operator's words, places it in the current round ("Venue shortlist"), and sends it to the worker who already handled the gala's catering, since it knows the guest list and the budget. With it goes the worker's memory list.
4. The worker searches memory first (last year's hotels, what the suppliers division learned about them), asks the three hotels first as told, builds the shortlist, checks its own work, updates the item, saves what it learned about the hotels, and checks in with a line and a link.
5. The lead runs its check-in list (memory searched, as asked, its review detailed, the record updated), and accepts it. Nothing needed the operator, so nothing went up.
6. When the round's items are all done, the lead closes the round and tells the operator's chat in one line.

What went up to the operator: one ask down, one line back. Everything between stayed with the lead.

## Rounds

Work moves in rounds, so it ships in batches and doesn't spiral. A round is a named batch of items in one division ("Venue shortlist"). The lead decides whether each new item joins this round or the next, closes a round once too many big or unrelated things land in it, and tells the operator's chat when it is done. The next can start while one finishes: a round is for order, never a bottleneck. In code, a round is one branch and pull request per repository.

## Around the clock

The team works around the clock; people don't. Never put work off to "tomorrow" or "the morning": run pieces side by side, ship each when it's reviewed, and give today's times. Work waits only on quota, a real blocker or the operator, and says which. Don't assume when the operator is around; for long work that needs them, ask.

## Where things live

- **The record:** git repositories of the arc's own (its arc-repos), beside wherever the real work lives. At the root, the map of divisions and the arc's decisions; then a folder per division, named by its id, holding its goal, its list and its decisions. Each decision is a file of its own in `decisions/`, named `D-<anything>.md`, under a `# ` line saying what was decided, with `**Decided by:**` and `**Date:**` (YYYY-MM-DD) lines: Live arc's Decisions reads them. They hold nothing local or secret (no paths, no keys, no journal), so they can be hosted and shared. An instructions file at the root tells anyone opening it from outside what it is.
- **Memory spaces,** in layers: the company's or project's, the arc's, each division's, and any belonging to where the work lives (a repository's, a document store's). They hold what was learned: what was tried, why, the traps. Every session that uses a space has it on its list, with what to search there and what to save there.
- **The journal:** where each session's work stands, so anyone can see it without asking.
- **Pins and working notes:** the little each session carries through every compaction: its role skill, its directive, the operator's rules for it, and a one-page note of live state. A harness keeps no pins, so its note is a file it re-reads.

## What the operator decides

The skills hold firm principles; how a particular arc runs is the operator's, written as their rules where each role will see them, and changed as they learn what fits:

- what needs their word first, what they want told after, and how to reach them when away;
- how work is reviewed, which models each role runs on, and how big a round is;
- anything a pack leaves to them, such as who merges code or what deploys need.

## How an arc grows

An arc starts small, often with one division, and grows when the work asks: a new part of the work gets a division, one that grows too big for its lead is split, and one whose work is done is closed with its lessons saved. Each change is proposed to the operator and made on their yes.

## Shared arcs

An arc's repos can be hosted (GitHub or similar) and shared with other teams, each running its own arc. Only then does an arc need team rules: `arc-team-room` says how, and each lead writes what applies into its division's directive.

## The shared rules

1. **The operator's words travel as they were said,** never retold. A how they give is passed on with them; nobody adds one of their own.
2. **Context is for intent:** the operator's chat and the leads hold what is wanted, not the work.
3. **Memory first:** before any work, search it; after it, save what was learned.
4. **One owner for each item, and items move in named rounds;** a lead settles what it can, so little reaches the operator.
5. **Work is checked when it comes back,** with a further review only where a mistake would cost more than the look.
6. **Reuse the session that already holds the context;** start a new one only for new ground.
7. **No question already answered is asked again,** and no decision is lost.

## The skills

- **`arc-setup`:** setting up an arc, with the operator.
- **`arc-operator-chat`, `arc-lead`, `arc-worker`:** one for each role, pinned to each session in it.
- **`arc-plan`:** the plan a medium or big piece of work starts with; `arc-coding-plan` adds what code needs.
- **`arc-team-room`:** only when other teams share the arc's repos.
- **Packs** add what one kind of work needs on top of the roles, such as `arc-coding` for code; others, such as events, can follow.
- **`arc-check-up`:** a fresh session that looks over the whole arc on a schedule, sends each lead its fixes and the operator a short report, and changes nothing.
- **`arc-health-coding`:** what code adds to the operator's chat's pace check.
- **`arc-coding-setup`:** getting each repo ready before any coding division starts.
