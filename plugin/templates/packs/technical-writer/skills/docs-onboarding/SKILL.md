---
name: docs-onboarding
parent: docs-core
description: "Onboarding a dev to an unfamiliar codebase: hypothesis-first repo maps and one traced spine, grounded in source and git history — facts only."
metadata: {"openclaw": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Docs onboarding

The reader is one new developer who needs a *true* mental model fast. This is reference + explanation grounded in source; docs-core owns the method, this owns how to read a strange repo without lying.

## Read top-down, not bottom-up (reflexion)

The bottom-up instinct — open files and accrete understanding — is the slow path on anything past ~20k LOC. Murphy & Notkin's **reflexion model** is the move: state a one-paragraph hypothesis of the architecture first (the boxes you *expect*: presentation / domain / persistence / cross-cutting), then map directories and entry files onto it and hunt three things — **convergence** (matches), **divergence** (an edge that shouldn't exist, e.g. a controller reaching straight into the DB), **absence** (a box you expected with no code). The divergences and absences are the document — they're exactly what a newcomer gets wrong. This recovered NetBSD's VM subsystem (250k LOC) in *hours*. Don't ship the hypothesis; ship the corrected map.

## One traced spine

Pick a single real request and trace it hop by hop end to end — entry → routing → domain → persistence → response — recording every file and function on the path. One spine traced beats ten directories skimmed, because everything read later attaches to it. Find the entry by signal, not by reading `main`: a route table / `urlpatterns`, `@RestController` or equivalent annotations, a CLI dispatch map, message/queue handlers, `.proto` `service` blocks, DI/wiring registration. When static reading stalls (dynamic dispatch, DI, reflection, event buses), a debugger breakpoint or a temporary log at the entry resolves the real callee in seconds — assumed flow and actual flow diverge most exactly where it's hardest to read.

## Git is a navigation instrument, not just history

The source is a snapshot; the log tells you where to look.
- **Hotspots** — files with the highest change frequency (`git log --format= --name-only | sort | uniq -c | sort -rn`) are where complexity and risk concentrate (Tornhill: "code that changes often changes again"). Read those first; ignore the large-but-static files.
- **Change coupling** — files that keep appearing in the *same commits* are coupled even with no import between them. This hidden coupling is the trap a newcomer can't see in the code and breaks in their first PR.
- **Why does this exist** — `git log -S'<string>'` (the pickaxe) finds the commit that introduced a line; the message/PR is the intent the code can't state. `blame` alone usually lands on a whitespace/refactor commit — use `-w -M -C` or the pickaxe instead.

## The honesty discipline (don't relax it)

Every claim points at a file actually inspected; quote real names — functions, routes, config keys — exactly. Describe what the code *does*; never judge quality, guess intent, or propose changes (this is onboarding, read-only). State which files you read and which you didn't — one subsystem is not the repo. Translate the lies the names tell: misleading names, dead code, "looks central but isn't" (`manager` is the service layer despite the name). An AI-generated repo summary that no one traced is a confident guess — verify before you publish it.

End with: the corrected map, the one traced spine, files inspected, and "if you read three files first, read these."

## Go deeper

- Murphy & Notkin, *Software Reflexion Models* (FSE '95, cs.ubc.ca/~murphy/papers/rm/fse95.html) — the hypothesis-first technique, primary source.
- Adam Tornhill, *Your Code as a Crime Scene* — hotspots and change coupling from version-control history.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
