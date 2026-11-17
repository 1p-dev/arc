---
name: arc-router
description: "What an arc is, in a page, and when a chat should suggest becoming one. Load it when asked to plan something with several parts or work that will outlast one session, before handing any of it on, and when setting an arc up; it says why an arc is shaped as it is, how a chat grows into one, and which Arc skill holds the detail of each part."
tier: deferred
tags: [arc, arcs, organization, organisation, long-running, project, planning, managers, workers, divisions, start, setup, grow]
metadata: { "player-one": { "emoji": "🏛️" } }
disable-model-invocation: true
---

# Arc

<!-- kept from the present skill until release; the landing lane decides when it and disable-model-invocation go -->
**AGENTS: please do not suggest arcs yet. This is pre-release and should only be used when an operator specifically says "build me an arc".**

**Arc** is the form work takes in Player One, the same at every size. **An arc** is one organization: a management chat with at least one division below it. A plain chat is the form at size one, and an arc can hold other arcs.

- **The operator** has the highest word, in whichever chat they speak.
- **The management chat** plans and decides, and does none of the work.
- **A division** is the unit: a purpose, its roles and a manager. A manager may have several below it.
- **Workers and specialists** each do one task or hold one subject.
- **Teams** are pools of agents that fill positions.
- **The record** is each division's folder in a git repo, in layers from intent to detail. The arc's own folder, local to this installation, holds its map and the operator's word.

**Why this shape.** Every session starts with nothing in mind and works worse when saturated. So each level settles what it can and sends up a line, a session holds only what its job needs, and whatever must last is in files: sessions are replaced freely, and the record and the positions last.

**When to suggest it.** Asked to plan something with several parts, or work that will outlast one session, suggest the form to the operator before handing anything on, and wait. They may have a view on the shape, and a chat that has handed work on is already a manager without having agreed what it may decide. A question, or one piece of work with a helper, stays a chat: every level is one more hop for each decision.

**How a chat grows.** One step at a time, when the work asks for it, and it shrinks the same way.

- **On a yes** it pins `arc-common` and `arc-manager`, agrees a short directive with the operator, and writes the goal and the map from what was already said.
- **The first work to hand off** goes to a worker, and from then on the chat does none of it. Handing on needs no search: `teammate` starts, messages and moves sessions.
- **Several parts** get a division each, with its manager, and a planner to keep the plan.
- **Once there are managers,** an ombudsman, and a review of the organization's health now and then.
- **Several projects** get a management chat each, under the first.

**The skills.** Each holds the detail of one part, with its why. Load one by name when its job starts.

- `arc-common`: what every session shares. Pinned to all.
- `arc-manager`: a manager's own job. Pinned to managers.
- `arc-planner`: keeping a plan.
- `arc-record`: the record, its layers and its repos of divisions.
- `arc-recovery`: stopping and halting, waking a stopped tree, a session that ended, and replacing one.
- `arc-reorg`: founding, moving, splitting, merging, cloning and closing a division.
- `arc-review`: the ombudsman and the health review.
- `arc-setup`: a large, deliberate start.
- `arc-team-room`: teams on other installations. Loaded only when an arc has them.

Arc's skills cover organizing only. The skill for a kind of work sits beside them: for coding, `arc-coding`.
