---
name: docs-tutorial
parent: docs-core
description: "Writing the learning quadrant — a hand-held lesson the beginner runs start to finish, where the teacher owns the goal and guarantees the result."
metadata: {"openclaw": {"emoji": "🎓", "always": false}}
disable-model-invocation: true
---

# Docs tutorial

docs-core owns the compass, the type gate, and the tested-example rule. This is the **learning** quadrant only — below is the non-obvious craft.

## The inversion that catches everyone

A tutorial is not a how-to with training wheels. The roles flip:

- **You own the goal, not the reader.** They have no goal yet — they're acquiring competence, not getting work done. So you choose the destination to *teach*, and it is fine — correct, even — that the result is useless in the real world. "Build a guestbook app" is a good tutorial even though nobody ships it.
- **Responsibility is the teacher's.** In a how-to the user owns getting in and out of trouble; in a tutorial, if they get stuck, that is **your** bug. There is no "if this fails, try…" — failure is not allowed.
- **Contrived on purpose.** Strip everything the real world throws in; a tutorial "eliminates the unexpected" and that's the feature. Pin versions, fix the dataset, hardcode the path. Realism is for how-tos.

## The absent-instructor mandate

You must be present yet you are condemned to be absent — you can't watch the learner stumble and correct them. The only compensation is **perfect reliability**: it works for every reader, every time, or it is broken. A tutorial that dies at step 7 destroys trust irrecoverably, because the learner can't diagnose it and has no you to ask.

So the bar is higher than "tested once":
- Run the whole thing end-to-end on a **clean machine / fresh container**. Your dev box has accumulated global tools, caches, env vars, and a lockfile-shaped halo the reader lacks — "works on my machine" is the default failure mode of tutorials.
- **Pin every version and commit a lockfile.** Unpinned installs resolve newer deps on the reader's machine months later and silently break the run.
- **Keep it executing in CI.** doctest-style output matching is brittle — one formatting change reds the build. Prefer the modern pattern: fenced blocks become real test items (hf-doc-builder turns each labelled block into a pytest item; mdBook `test`), with hidden setup/asserts that never render. The reader sees clean prose; CI runs the truth.

## Name the result at every step

The reward loop *is* the pedagogy — purpose, action, and result must be joined so each step is a cradle for "it worked." Concretely:

- After every action, state what they'll see: "The output should look something like…", "Notice that…", "You'll now see a green check." Give the **exact expected output**, not a description of it — anxiety about "am I on track?" is what makes learners quit.
- One action per step. No branches, no "you could also", no options — every choice is load the absent teacher can't field. Let patterns emerge from the concrete; never teach the pattern.
- Minimal "why," linked out. One clause is the budget: "We're using HTTPS because it's more secure." More than that is the classic contamination — theory stalls the doing.

## Voice and entry point

Use **"we"** — "first we do x, now we do y" — it makes the reader not-alone. Imperative, zero ambiguity. Concrete and physical: "click the blue Save button," not "persist the configuration."

Time-to-first-success is the retention gate: setup/install is where most readers abandon, and a first visible win past ~10 minutes multiplies drop-off. Push the first recognisable result as early as possible; move heavy install/signup into prerequisites or a one-line bootstrap rather than making them earn the first reward through twenty minutes of yak-shaving.

Go deeper: Diátaxis on tutorials (diataxis.fr/tutorials/) for the absent-instructor and reliability doctrine; Hugging Face "From doctest to runnable Markdown" for keeping examples green in CI without brittle output-matching.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
