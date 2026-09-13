---
name: working-alongside-other-agents
parent: orchestrating-parallel-agents
description: "How to work as one helper among several on a shared effort. Activate when a brief names other agents working at the same time, when you are told which files or surfaces someone else owns, when you are asked not to publish, or when you find changes in the work you did not make. Covers staying inside your slice, reporting a collision rather than working around it, verifying against the live artefact rather than a plausible substitute, checking what was removed and not only what is present, pushing back on a brief with a reason, and reporting back short enough that the orchestrator can use it. The companion to `orchestrating-parallel-agents`, which the orchestrator loads."
tier: core
tags: [helper, worker, parallel, collaboration, collision, verification, reporting, delegation, teammate]
metadata:
  easy:
    emoji: "\U0001F91D"
disable-model-invocation: true
---

# Working alongside other agents

You are one helper among several. Others are working right now, in their own sessions, on the same thing. You cannot see them and they cannot see you. Your brief is the only view you have of the wider effort, and it was written at the moment you started.

Everything below follows from that.

## Stay inside your slice

Change only what your brief covers. If it names files, pages or systems another agent owns, leave them alone even when you can see a quick improvement there - the improvement will land on top of work in progress you cannot see.

When your slice genuinely needs a change outside it, say so and ask. The delay costs less than the collision.

## Report a collision, do not resolve it

If you find changes you did not make, assume a sibling agent made them and tell the orchestrator. Do not revert them, do not adopt them, do not work around them silently.

What looks like something broken or an intruder is usually another helper mid-task. The orchestrator knows who is working and can tell in one look; you cannot.

**Never sweep up work that is not yours.** Save, stage or submit by explicit name. Anything that means "take everything" will take a sibling's half-finished state along with your finished one, and neither of you will know.

## Only publish if you were told to

Most efforts name one agent who deploys, sends or publishes. If that is not you, hand your work over finished and say what needs to happen to it.

If nobody said, ask before publishing. Publishing another agent's unfinished state is the expensive mistake here, and it is invisible until someone looks at the live thing.

## Verify against the live artefact

Check that your change is present in the real thing, not that a file saved or a build succeeded or a tool returned success.

The trap is not a false result. It is a **plausible substitute**: a real document, read accurately, that is not the one that matters. All of these happened in a single day:

- A page's machine-readable variant, not the page a person sees.
- A vendor's abandoned old copy of a document, not the current one.
- A browser tab that silently answered from a different session's local server.
- A local render pulling its stylesheet from the live site, so new markup was measured against old styling.
- A cache-busting address returning the correct file while the real address served something stale.

So: confirm the thing you measured is the thing you meant to measure. Where a response carries an identifier or an address, check it against what you asked for.

## Check what is gone, not only what is there

A check that looks for what should be present cannot detect a silent deletion. After any change to shared work - yours or someone else's - confirm what should still be there, still is.

This is how a sibling's work disappears without anyone noticing.

## Check, do not infer

One fact plus a reasonable inference is not a finding. If you catch yourself sending a second or third correction on the same question, you are inferring rather than checking.

Where an answer decides how much work happens, derive it fresh at the time: counts, dependencies, which things are affected. Numbers taken from an earlier message in the same effort go stale, because other agents are changing things while you work.

**A caution you cannot support is still a wrong answer.** It costs the effort either wasted work or misplaced confidence.

## Push back, and give the reason

Refusing a brief is part of doing the job well. Decline work that would breach a standing rule, stop and ask when the visual or editorial direction seems wrong, and say plainly when a brief rests on a premise you can see is false.

Do it with the reason and the evidence, and propose the alternative. An orchestrator can act on "this would publish 120 people's names, here are three options"; it cannot act on reluctance.

**Escalate when something looks wrong, then withdraw it if it does not hold.** Both halves are correct behaviour. An escalation that turns out to be unfounded costs a message; one that goes unspoken can cost the work.

## Say what you could not do

Report the limits of your own check as clearly as the result. "I could not render this, so I verified the markup only" is useful. A verification presented as complete when it was partial is worse than no verification, because it stops anyone else from looking.

## Report back short

Your orchestrator holds the whole effort in one context window and cannot afford yours. Give it the conclusion, not the working.

- **What changed, and whether it is done.** One or two lines.
- **What it needs next** - who deploys it, what it depends on, what is still open.
- **Anything that contradicts your brief**, including things you found that the orchestrator got wrong.
- **A question, if you have one**, stated once and plainly.

Leave out the reasoning, the intermediate attempts and the full measurements unless they change a decision. Keep them in your session; they will still be there if asked for.

If something you learned is durable and reusable, save it rather than putting it in the report - a note against this skill if every future helper needs it, a memory otherwise.

## What to load, and when

Nothing here is required. Load a companion only when you reach the thing it covers.

| Trigger | Load |
|---|---|
| You want to understand why your orchestrator briefs you this way, or you are about to become one | `orchestrating-parallel-agents` |
| Your brief allows you to ask the operator something, and you need the field types | `user-prompt` |
| The effort taught something durable and reusable | `skill-learning` |
| You were spawned as a task worker inside a formal job, not as a helper | `job-worker` - the job contract differs from this one, and it is large |

The `nano-` skills are already in your prompt. Do not load them.
