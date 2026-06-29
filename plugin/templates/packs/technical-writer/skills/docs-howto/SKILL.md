---
name: docs-howto
parent: docs-core
description: "Write a how-to: a competent reader, mid-task, gets one real-world goal done — steps and judgement only, no teaching, branch for the real world."
metadata: {"openclaw": {"emoji": "🧰", "always": false}}
disable-model-invocation: true
---

# Docs how-to

docs-core owns the compass and gates. This is the **task** quadrant only — application + action. The reader is already competent and mid-task; you are handing them tools, not teaching.

## Is this even a how-to (scope test)

A valid how-to sits between two failure modes Procida names directly:

- **Too open** — "build a web application" is a project, not a goal. No single right path exists, so it can't be one how-to. Split it.
- **Too mechanical** — "how to turn the tap clockwise" describes tool operation, not a human goal. Documenting what a button *does* is reference. Insulting an expert with the obvious is the most common how-to smell.
- **Just right** — "calibrate the radar array", "migrate the database to Postgres". A real, bounded goal a competent person actually has.

If you can't name the reader's goal in the title as a verb phrase, you don't yet have a how-to.

## The control inversion (this is what makes it not a tutorial)

In a tutorial **you** control the situation and eliminate the unexpected. In a how-to **you do not** — it's the real world, anything can disrupt the path, and the *reader* owns getting in and out of trouble. What follows from this and nothing else:

- **Fork and branch.** A how-to "typically forks and branches, describing different routes to the same destination." Use **conditional imperatives** — "If you use X, do Y." That isn't hedging; it's how you cover real conditions without forcing one rigid line.
- **Let them enter and exit.** Start and end at a *meaningful* place, not at first principles. The reader joins mid-task and leaves the moment the goal is met. Practical usability beats completeness — an exhaustive guide is a worse guide.
- **Anticipate, don't accompany.** The mark of a good how-to: it "appears to anticipate the user" — the helper who hands you the tool you were about to reach for. That comes from knowing the task's rhythm, not from logical sequencing alone.

## Title as imperative, not gerund

Bare-infinitive imperative — "Configure SSO with Okta", **not** "Configuring SSO", never "SSO configuration". This is not style preference:

- gerunds mistranslate as the first word of a title and burn characters in nav;
- the imperative stem matches how people actually search and Ctrl+F — "how do I **configure**…", not "configuring".

Reserve gerund/noun-phrase headings for explanation pages, never task pages.

## Inside a step

- **One action per step.** "Review the ticket and assign it and notify the owner" is three steps. Compound steps hide which one failed.
- **Location before action** (Microsoft's rule): name *where* before *what* — "On the **Design** tab, select **Header Row**." A reader who can't find the surface can't do the verb. Drop the locator only when the action is in the same view.
- **Why is a clause, never a paragraph.** Theory breaks a working reader's flow; link out for it.
- **End on confirmation.** A line that proves the goal is met — the expected output, the green check — then related goals. No summary.

Go deeper: Diátaxis — [how-to guides](https://diataxis.fr/how-to-guides/) and [tutorials vs how-to](https://diataxis.fr/tutorials-how-to/) (Procida, the primary source); [Google headings style guide](https://developers.google.com/style/headings) for the imperative-title rule.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
