---
name: dev-onboarding
parent: dev-core
description: Orienting in an unfamiliar codebase by where it churns, what changes together, and what runs — not by reading top to bottom.
metadata: {"player-one": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Getting oriented in an unfamiliar codebase

Reading a repo top-to-bottom or biggest-file-first is the slow path. Orient by where the
code actually lives and moves. The basics (read source, cite files, don't invent) are in dev-core.

## Find the part that matters before reading anything

A big or ugly file only matters if someone touches it. Rank by **change frequency × size/complexity** —
Tornhill's hotspot signal. Concrete:

```
git log --since='6 months ago' --name-only --pretty=format: | sort | uniq -c | sort -rn | head -30
```

The top of that list is where the system's actual behavior and risk concentrate, and where reading
pays off. A 4000-line file with two commits in a year is probably stable/generated — skip it.

## Trust what changes together over what imports what

`grep`/import graphs miss the real coupling. Files that keep appearing in the **same commits**
are coupled even with no static dependency (a parser and its serializer, an API and its client).
This catches the "I changed X, why did Y break?" surprises. Tornhill's working threshold: ignore
coupling below ~30% co-change; use a 2–3 month window so dead history doesn't distort it. Pull
co-committed files for a hotspot with `git log --format= --name-only -- <file> | sort | uniq -c`.

## Data before control flow

Find the schema, the core structs/types, the migrations — read those first. Pike: "Data dominates…
the algorithms will almost always be self-evident." Brooks: show me your tables and I won't need
your flowcharts. The shape of the data tells you what the code can and can't do faster than tracing
any function. Migration files double as a dated changelog of how the model evolved.

## Trace from a real entry, not from the top

Pick one concrete behavior (one request, one CLI command, one event) and follow it bottom-up from a
real call stack — set a breakpoint or add a log at the entry and run it. Then pivot top-down to the
data it touches. This cycle (execution → data → execution) is how you build a model that survives;
exhaustive static reading does not. The smallest set of files on one real path beats a tour of all of them.

## Tests are the only docs that can't lie

Comments and READMEs rot; tests run in CI or they're deleted. Read the test for a module before the
module — it states inputs, outputs, and the contract the authors actually defend. `foo.ts` →
`foo.test.ts` side by side. When a comment and the code disagree, the code wins; flag the comment, don't trust it.

## Recover intent with git, not guesses

`git blame` the confusing line → open the PR/commit it came from. `git log -L :func:file` shows one
function's whole evolution. Most "why is this here" answers (a perf hack, an edge case, a past bug)
are in that history, not the code. Don't delete or "simplify" something whose origin commit you haven't read.

Go deeper: Adam Tornhill, *Your Code as a Crime Scene* (hotspots + change coupling, with the `code-maat` tooling).
Corey Cleary, "Learning a codebase by reading tests" (coreycleary.me).
