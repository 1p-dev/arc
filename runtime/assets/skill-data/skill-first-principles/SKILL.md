---
name: skill-first-principles
parent: skill-router
description: "Read before writing or editing any skill, prompt or agent instruction, whatever the domain: a skill stores the particular way we do a thing here, the specifics the model cannot know, never a tutorial on fundamentals, and it stays small. Triggers: write a skill, create a skill, edit a skill, write a prompt, agent instructions, how should I write this, this skill is bloated."
metadata:
  {"player-one": {"emoji": "🧭"}}
tier: deferred
tags: [skills, authoring, rules, first-principles, writing, prompts]
disable-model-invocation: true
---

# West's First Principles (Skills)

**This skill is constitutional: every other skill is measured against it. Change it, or add a note to it, only when West has reviewed the change and said so explicitly,** so that the measure does not drift one well-meant edit at a time.

"Don't teach your grandmother how to suck eggs." When working with LLMs, we don't need to tell them how to write code, or anything else they are trained to do. They already know how.

A skill isn't a tutorial on the fundamentals. It's where we store **experience**: the specific, hard-won knowledge the model can't have on its own. How *we* do this, what *this* person prefers, how *this* business runs, the quirks of *this* system.

When we make a skill, we tell the LLM four things:

1. **What's available.** The tools, information, people, or options it has at its disposal.
2. **How to use them.** The contract (how to invoke, what's expected, what comes back) ONLY where it is not available elsewhere. A tool's schema and description already are its contract: don't repeat them.
3. **The goal.** What we're actually trying to achieve.
4. **The why.** Why we're doing it. To an LLM this is often as important as the goal: with the reason, it can judge the cases we didn't write down.

Then we give the instruction, and let the LLM work the rest out.

---

## A skill is a guide to a WAY of doing something

The model already knows how to write, reason, code, summarise and plan. What a skill captures is **the particular way *we* do a thing here**, and that applies far beyond code:

- **Code.** You can write it a hundred ways. A skill says that on this platform we do it *this* way, with these tools, this pattern, this convention.
- **Writing.** The model can write. A skill says how *we* write: our tone, our house style, the shape this newsletter, report or email always takes, the words we never use.
- **Business process.** The model can reason. A skill says how *this* business runs the thing: the order of steps to onboard a client, what the refund policy actually is, who signs off on what.

---

## What this means in practice

- **Don't re-teach the fundamentals.** TypeScript, grammar, arithmetic, how email works: the model has all of it. Re-explaining wastes space and defocuses the intelligence.
- **Don't prescribe the obvious steps.** Skip "first open a document, then add a heading". State the goal and the constraints, then let it sequence (unless this is extremely important to the creator).
- **State what a thing is, not what it isn't.** Say where something lives and what it does, then stop. "It's not in the header" usually just re-emphasises the wrong idea. Say what something is *not* only when it heads off a specific, likely misconception, and then say it once.
- **As a rule, describe the present, not the history.** "Moved to", "used to live at", "no longer has" is usually a changelog, and the agent reading the skill never saw the old version -- so prefer the current state, written as if it had always been so. Keep the past where the reader needs it: a fact that still operates today (an old route that redirects), stated as what happens now, or a skill whose subject is the history itself, such as a migration.
- **Do document what's specific, and capture the way.** How does it behave here? What does *done* look like? What goes wrong? The non-obvious convention, the order things must happen in, the preference, the quirk, the judgement that only makes sense once you've been burned by getting it wrong.
- **Give it a short checklist.** LLMs often appreciate one to check their work against. Keep it SHORT: a few lines, each one thing to check, never the skill said again.

## The test

Before adding a line to a skill, ask:

> Would someone who already knows this craft, handed the same context and the same goal, need to be told this?

If no, delete it. The model doesn't need it either.

If yes, it's a real specific: a constraint, a preference, a domain quirk, a non-obvious invariant, the *way* we do it here. Keep it, and say *why*.

## Keep it small

- **Don't let a skill bloat.** Skills bloat fast, and every line the model doesn't need is one it has to read, weigh and reconcile against what it already knows, crowding out the specifics only you can supply.
- **Split a skill when it has grown too large to be usable, or covers too many different domains.** `skill-refactor` has how.

## Personal skills

A personal skill holds one person's or one agent's way of working, and stays with them. Names, preferences and personal details belong in it: they are the point.

## Shared skills

A shared skill is read by a project, a team, an installation or everyone. Write only what is true for every reader, and keep personal information and names out of it, since an agent copies what it reads as fact. Use a placeholder or a neutral example.

---

## Guidelines, a few hard rules, and the reason for each

Most of what a skill says is a guideline: the way we usually do it here. Models think on the fly, and that is useful, so a skill leaves them room to. A skill that reads as a wall of rules takes that room away, and the agent stops judging and starts complying.

- **Keep hard rules few, and say which they are.** A hard rule is one where getting it wrong costs something real: lost work, a leaked secret, a record nobody can trust. Mark it as a rule.
- **Give the reason with every guideline and every rule.** An agent that knows what the author was trying to achieve can serve that aim in a case the skill never imagined. A clause is enough: "so that ...".
- **Before adding a rule because something went wrong once,** ask whether the agent lacked a rule or lacked the reason. Usually it lacked the reason. Rules added one failure at a time are how a skill turns into a rulebook.

## Checklist

Before you save a skill
- [ ] Every line passes the test: someone who knows the craft would need to be told it
- [ ] It says what's available, the goal and the why
- [ ] No contract a tool's schema already gives
- [ ] Hard rules are few, and each has its reason
- [ ] Shared skill: no personal information or names
- [ ] One domain, small enough to use; otherwise split
