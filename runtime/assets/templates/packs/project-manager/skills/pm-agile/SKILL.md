---
name: pm-agile
parent: pm-core
description: "The sprint craft pm-core doesn't cover: traceability that survives squash-merge, Work Item Age as the live metric, throughput-as-forecast, and a sprint protected at the goal not the item list."
metadata: {"player-one": {"emoji": "🔁", "always": false}}
disable-model-invocation: true
---

# Agile delivery & traceability

pm-core owns the gates, single-owner and honest-status. pm-planning owns estimation, critical path and buffer. This is the sprint-and-flow layer — what only shows up after you've run real ones.

## Traceability: put the ID in a trailer, and beware the squash

- Every change traces ticket → branch → commit → PR → release. The durable place for the link is a **commit trailer** (`Refs: PROJ-123`, blank line before it, machine-parseable by `git interpret-trailers`) — not the subject line, which tools mangle.
- The gotcha that quietly breaks the chain: **GitHub's "Squash and merge" generates a new commit and drops per-commit trailers.** If you squash, the PR title/body must carry the ID (enforce it) or the link to the ticket dies at merge. Pick one merge strategy per repo and make the ID mandatory in whatever survives it.
- Use the ID verbatim; never invent or normalise it. No ticket, no branch.

## Work Item Age is the metric you act on; velocity is not

- Velocity inflates without anyone lying: points balloon as a team learns to estimate higher, so velocity rises while delivery is flat. It is a *trailing* number about *completed* work — useless mid-sprint.
- **Work Item Age** (how long an in-progress item has been open) is the one flow metric you can change *today*. It's leading, not trailing. Run standup **right-to-left, oldest in-progress item first** — finishing old work beats starting new. Standup is flow management, not a status round-robin.
- Set a **Service Level Expectation** (e.g. "85% of items finish in ≤5 days") from your own history. Items past the **85th percentile** of past cycle time need attention; past the **95th**, swarm now. WIP cap > items finishing → you're starting faster than you ship; that *is* the cause of aging.

## Throughput forecasts in ranges; a single number is a lie

- For "when will it be done," forecast from **throughput** (items done per period), not a velocity point estimate. A Monte Carlo over the last ~6–12 sprints gives "85% confident by date X" — commit at the confidence the sponsor needs, not at the mean (which busts ~half the time). Limiting WIP is what makes the forecast hold.

## Refine continuously; don't weaponise Definition of Ready

- Keep **3–6 sprints** of refined backlog ahead — no more. Refining items you'll never pull is waste; an item refined months early is re-refined when it surfaces.
- **DoR as a hard approval gate is itself an antipattern.** Use it as shared understanding of "enough detail," not a bouncer that blocks pull and offloads thinking onto a checklist. The developers who'll *do the work* size it — lead-only or PO-pre-estimates kill engagement and the estimates don't hold.

## Protect the Sprint Goal, not the item list

- The commitment that's sacred is the **Sprint Goal** (one sentence of intent), not the exact set of tickets. The plan flexes toward the goal as you learn; the goal holds.
- New urgent work is an open trade-off with the sponsor: **swap out something of equal size**, never silently add. The cost of the interruption is the re-context, not the task — a few mid-sprint inserts a week and the team stops finishing anything.

## Won't do

Trust a subject-line ID through a squash · manage by velocity mid-sprint · commit at the mean of a forecast · refine a year of backlog · turn DoR into a gate · protect the item list while the goal drifts · pile on work without a swap.

Go deeper: Stefan Wolpers, *"28 Product Backlog and Refinement Anti-Patterns"* (age-of-product.com); ProKanban / Daniel Vacanti on Work Item Age and SLEs (prokanban.org).
