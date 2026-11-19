---
name: skill-first-principles
parent: skill-router
description: "Read before writing or editing any skill, prompt or agent instruction, whatever the domain: a skill stores the particular way we do a thing here, the specifics the model cannot know, never a tutorial on fundamentals. Triggers: write a skill, create a skill, edit a skill, write a prompt, agent instructions, how should I write this."
metadata:
  {"player-one": {"emoji": "🧭"}}
tier: deferred
tags: [skills, authoring, rules, first-principles, writing, prompts]
disable-model-invocation: true
---

# West's First Principles (Skills)

"Don't teach your grandmother how to suck eggs." When working with LLMs, we don't need to tell them how to write code, or anything else they are trained to do. They already know how.

A skill isn't a tutorial on the fundamentals. It's where we store **experience**: the specific, hard-won knowledge the model can't have on its own. How *we* do this, what *this* person prefers, how *this* business runs, the quirks of *this* system.

When we make a skill, we tell the LLM three things:

1. **What's available.** The tools, information, people, or options it has at its disposal.
2. **How to use them.** The contract: how to invoke, what's expected, what comes back.
3. **The goal.** What we're actually trying to achieve.

Then we give the instruction, and let the LLM work the rest out.

That's how we're building the system.

---

## A skill is a guide to a WAY of doing something

The model already knows how to write, reason, code, summarise and plan. What a skill captures is **the particular way *we* do a thing here**, and that applies far beyond code:

- **Code.** You can write it a hundred ways. A skill says that on this platform we do it *this* way, with these tools, this pattern, this convention.
- **Writing.** The model can write. A skill says how *we* write: our tone, our house style, the shape this newsletter, report or email always takes, the words we never use.
- **Business process.** The model can reason. A skill says how *this* business runs the thing: the order of steps to onboard a client, what the refund policy actually is, who signs off on what.
- **Personal.** How *this* person likes things done: their preferences, who's on which list, the tone to take with them, the rules that are obvious to them but to no-one else.
- **Third-party systems.** The model knows APIs in general. A skill says how *this* service behaves, what *this* endpoint expects, where *this* one bites.

It's **experience**, written down. Not the fundamentals the model already owns, but the specifics it can't know until someone who's done it tells it.

---

## What this means in practice

- **Don't re-teach the fundamentals.** TypeScript, grammar, arithmetic, how email works: the model has all of it. Re-explaining wastes space and defocuses the intelligence.
- **Don't prescribe the obvious steps.** Skip "first open a document, then add a heading". State the goal and the constraints, then let it sequence (Unless this is extremely important to the creator)
- **State what a thing is, not what it isn't.** Say where something lives and what it does, then stop. Negative reinforcement -- "it's not in the header", "this isn't the settings page" -- usually just re-emphasises the wrong idea and spends the reader's attention for nothing. Only say what something is *not* when it heads off a specific, likely misconception (for instance, that moving this chat's project also changes the header's own selection), and then say it once.
- **Describe the present, not the history.** "Moved to", "used to live at", "no longer has" is a changelog, and the agent reading the skill never saw the old version -- write the current state as if it had always been so. Keep a past-tense fact only when it still operates today (an old route that redirects), and state it as what happens now.
- **Do document what's specific.** What's available here? How does it behave? What does *done* look like? What's the failure mode, the thing that goes wrong?
- **Do capture the way.** The non-obvious convention, the order things must happen in, the preference, the quirk, the judgement that only makes sense once you've been burned by getting it wrong.
- **Trust the model to compose.** Given what's available and a clear goal, it can plan and execute. Don't pre-chew the plan unless the plan itself is the non-obvious part.
- **Refer to skills and resources by NAME, not by file path.** To point at another skill, name it (`the-name`) and let the runtime find it. Hardcoded paths (`~/.1p/skill-data/...`, `/data/state/...`) are brittle: they differ across hosts (bare-metal vs k8s), go stale on a move, and tempt the agent to read a file directly instead of loading the skill (which attaches its accumulated NOTES). Name the thing; trust the tooling to resolve it.
- **A `parent:` in front matter names a loadable skill, never a nano skill.** The nano layer is the base prompt every agent already carries; it is not a skill to load, so it is never a parent, and a skill's description never tells the reader to load one. A child skill that sits behind base-prompt guidance simply has no `parent:`.
- **A helper you ship with a skill fails loudly when its credentials are missing.** A script that swallows a missing key, an absent config file or a refused login and answers "nothing found" reports a clean empty result for as long as nobody checks it, which is worse than an error because nobody ever looks. Resolve a state-directory path through `PLAYER_ONE_STATE_DIR` (the current location first, then any legacy one) rather than hardcoding it, and raise when the credentials are not there.

## The test

Before adding a line to a skill, ask:

> Would someone who already knows this craft, handed the same context and the same goal, need to be told this?

If no, delete it. The model doesn't need it either.

If yes, it's a real specific: a constraint, a preference, a domain quirk, a non-obvious invariant, the *way* we do it here. Keep it, and say *why*. Then weigh it against what it costs: measure the skill before and after, give any growth a reason, and fold the change into an existing line or cut what it replaces.

## Why this matters

Skills bloat fast. Every line of "how to do the basics" is a line the model has to read, weigh, and reconcile against everything it already knows. Worse, it crowds out the lines that actually matter: the specifics only you can supply.

Tell the model what's true about *this* thing. Let it bring the rest.

---

## Guidelines, a few hard rules, and the reason for each

Most of what a skill says is a guideline: the way we usually do it here. Models think on the fly, and that is useful, so a skill leaves them room to. A skill that reads as a wall of rules takes that room away, and the agent stops judging and starts complying.

- **Keep hard rules few, and say which they are.** A hard rule is one where getting it wrong costs something real: lost work, a leaked secret, a record nobody can trust. Mark it as a rule. Everything else is a guideline, written so the agent knows it may adapt it when the situation calls for that.
- **Give the reason with every guideline and every rule.** An agent that knows what the author was trying to achieve can serve that aim in a case the skill never imagined. An agent told only what to do often gets it wrong, simply because it did not know what the skill's author was after. A clause is enough: "so that ...".
- **Before adding a rule because something went wrong once,** ask whether the agent lacked a rule or lacked the reason. Usually it lacked the reason. Rules added one failure at a time are how a skill turns into a rulebook.

---

## Keep bookkeeping out of reasoning

A model reasons well and keeps books badly, so an instruction that hands it clerical work gets clerical work done in natural language: identifiers compared one at a time, overlaps hunted by hand, the count re-derived because the last two attempts disagreed. It reads as one short line when you write it and it is the most expensive line in the prompt.

- **Push set logic into the data source.** Search syntax, SQL and filters deduplicate server-side, exactly and for free. Write the queries so what comes back is already **disjoint** (`SAFE -RISK`, `SAFE RISK`, `-SAFE` covers the same ground as three overlapping queries) and there is nothing left to subtract.
- **A prompt that asks an agent to compare, subtract or reconcile two lists of identifiers is a prompt to rewrite**, not an instruction to word more firmly.
- **A decision procedure is one ordered walk, first match wins, and says so: "do not revisit".** Criteria that only resolve by holding several lists in mind invite exactly the recounting this rule exists to prevent.

This is not only about prompts. The same instinct belongs in a skill's worked examples and in any recurring task you author: give the agent the answer-shaped query, not the raw sets and an arithmetic problem.

---

## Who the output is for

Keep the reader in mind, because a skill usually serves two of them. Keep the seam clear.

- **Agent-facing** (contracts, tool surfaces, instructions, error text): the reader is the model or a capable practitioner. Be precise, use the real terms.
- **User-facing** (anything shown to the person the work is being done for): the reader is a **regular person, not a technician.** Treat them as one.

When you produce something for a user, assume they are not an expert and adjust both language and posture:

- **Plain language, no jargon.** "I was going to email the 3 people on your finance list", not "resolved contact-list:finance to 3 contacts with email channels". No internal names, status codes, or stack traces.
- **Tell them what they actually need:** roughly what is going on, how long to wait, whether you need anything from them, and what happens next. Not the ins and outs an expert would care about.
- **Posture: calm and in control.** You are doing the work for them. A regular person wants a clear picture and a clear next step, not a debug log.

The test: would someone outside the field understand this and know what to do? If not, reword it.
