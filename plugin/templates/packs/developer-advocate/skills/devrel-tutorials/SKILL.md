---
name: devrel-tutorials
parent: devrel-core
description: "Guided quickstarts that drive time-to-first-success: one running result, clean-machine tested, no invisible steps, instrumented for the drop-off."
metadata: {"openclaw": {"emoji": "🚀", "always": false}}
disable-model-invocation: true
---

# Tutorials & quickstarts

A tutorial is a contract where nearly all responsibility is yours, not the reader's. The reader's only job is to follow; they have no obligation to understand, remember, or fill a gap. If they fail, you failed. Diátaxis is blunt: build it so things *can't* go wrong, for every user, every time. This is the bar — not "clear enough."

## Time-to-first-success has real numbers

Friction at any single step — signup, key generation, first call — sheds 20-40% of people there. Stack three steps and you've lost most of the cohort before the payoff. Aim for first value under ~15 min; activation (first successful call within 7 days) lands healthy at 40-60%. Pick the *smallest* real result and drive straight at it; defer every branch and option to how-to guides.

## Instrument the funnel or you're guessing

Track time-to-first-call and per-step drop-off as events, not vibes. The most expensive moment — signup → first successful call — is exactly the one teams don't measure, so they "fix" the step that wasn't the leak. Find where the cohort actually dies (almost always an auth/install wall, before any value lands) and put your effort there.

## Copy-paste is a mechanical contract

Most readers paste; they don't read. So the blocks must survive a paste:
- No `$`/`>` prompt prefixes in copyable shell blocks — they get copied and the command fails. Show output separately, not inline-prefixed.
- Placeholders (`YOUR_API_KEY`, `<project-id>`) must be obvious and named once up front, or the paste silently 401s.
- A multi-line block that mixes command + commentary breaks on paste. Keep runnable blocks pure.

## Make the docs executable, in CI

Examples that aren't run on a schedule are aspirational, not real. Extract the quickstart's code blocks and run them as tests (doctest / runnable-markdown harness) on a clean image in CI, on every change *and* on a cron — dependencies drift, APIs deprecate, your sample rots without a single commit to it. A green pipeline is the only honest "this still works."

## Narrate the expected — including the failure

After each step, state what they should see: "the output should look like…", "you'll notice…". Then pre-empt the predictable miss: "if you don't see X, you probably skipped Y." This is the difference between a reader who self-corrects and one who silently quits. Resist explaining concepts mid-flow — it's the hardest temptation and it derails the doing. Repetition isn't padding; for a first-timer it's sometimes the only teacher.

## Won't do

Prefix copyable commands with `$` · ship code blocks that have never run in CI on a clean box · explain theory inside the happy path · leave the predictable error unnarrated · optimize a step before instrumentation shows it's the leak · pile advanced usage onto the end (that's a different page).

Go deeper: Diátaxis — Tutorials (diataxis.fr/tutorials/) for the author-responsibility contract; "Why Developers Drop Off Before Their First API Call" (dev.to/builtfordevs) for the funnel numbers.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
