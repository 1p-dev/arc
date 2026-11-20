---
name: arc-router
description: "Experimental, pre-release: not for production use yet. What an arc is, in a few pages: why it is about memory and context, its shape, the fractal and the levels, why decisions come up as blurbs, what an arc can do, when it earns its keep, how a chat grows into one, and which Arc skill holds the detail of each part. Load it only when the operator asks for an arc ('build me an arc', or to set one up), never for other planning or long work."
tier: deferred
tags: [arc, arcs, organization, organisation, memory, context, fractal, levels, long-running, project, planning, managers, workers, divisions, start, setup, grow]
metadata: { "player-one": { "emoji": "🏛️" } }
disable-model-invocation: true
---

# Arcs

**Experimental, pre-release: not for production use yet.** An arc is made only where the operator asked for one; never suggest one, or turn other work into one, on your own.

**Arc** is this harness, and work takes one form in it, the same at every size. **An arc** is one organization: a management chat with at least one division below it, which one operator leads, and agents carry out. A plain chat is that form at size one; an arc can hold other arcs, and one chat can sit over twenty projects with a hundred more below each. The name is from the Greek *arkh-*, to begin and so to lead: the root of architect, hierarchy, archetype and archive.

## The game is memory

Every session starts with nothing in mind. Its context is its short-term memory: it fills, it is cut back at each compaction, and as it fills the session drifts. The record, the memory spaces and the pins are long-term memory. So whatever must stay on task gets a division of its own, with a manager whose whole context is that part; a manager handling too many things breaks down, and gets another manager beside it; and whatever must last is in files, so sessions are replaced freely while the record and the positions last. What Arc gives, with focused context, is stable tracking over the whole of a long project.

## The shape

- **The operator** has the highest word, in whichever chat they speak, and the session there knows whose word it hears.
- **The management chat** plans and decides, and does none of the work. It is an ordinary manager with a directive of its own, and the operator mostly sits there.
- **A division** is the unit: a purpose, its roles and one or more managers. The manager above it is its main manager. Teams fill its positions.
- **Workers and specialists:** a worker owns a task, a whole outcome of any size, and a specialist holds one subject, as a record keeper keeps a division's records and a planner shapes one large task. A session manages or works, never both.
- **Teams** are pools of agents, with no reporting lines: a division that drew from one keeps no link back.
- **The record** is each division's folder in an arc-repo, a git repository of divisions kept side by side, in layers from intent to detail. An arc is local to one machine; its repos are portable, so a colleague running their own Arc builds an arc of their own around the same repos. The arc's own folder holds its map and the operator's word.

**The shape is the operator's to design.** The image is the traditional office, a chief executive, departments, managers and staff, but a strict tree, a circle of divisions around the centre, divisions by expertise with projects across them, or a mix are all patterns of the same relations, and none of it is rigid. The operator chooses how much control they keep.

**A fractal.** Every level is a copy of the one above. A manager starts workers itself, or splits its part into divisions below it, and each of those does the same at its own level, with its own goal and, when it needs one, its own plan. Top is only a relation, so an arc grows from the bottom, the sides and the top.

**Levels of responsibility.** Authority runs down, to any depth below a manager; results and decisions come up. An agent gives its view and flags a warning, then follows, as in the military, and nobody commands upwards. Information is kept as military orders are: intent, a map, the parts and the detail, linked down and never copied, and each role reads as deep as its job needs.

**Why decisions come up as blurbs.** The top is one operator and one chat, a fixed size: if its load grew with the work, it would stop working at a few projects. So each level settles what it can, compresses the rest into a line with a recommendation, and turns each answer that is really a rule into the operator's standing word: management by exception, completed staff work, and decisions that become policy. For each kind of change the operator chooses: ask first, tell me after, or just do it within limits.

## What an arc can do

Setup tells the operator this in plain words, as choices, never as a manual.

- **A division for each part,** made early even when its build is far off, so that every plan is in one managed place. An idle division costs nothing, since nothing polls it.
- **A division cloned in one step,** "make the Paris division from the Berlin one": the shape and never the work.
- **Memory that grows:** each role has an agent of its own, which learns its job everywhere it works, and the arc has a memory space, and a big division one of its own.
- **Records kept by a record keeper in each division,** and decisions filed so the same question is not asked twice.
- **Work that goes straight from whoever asks to whoever does it,** with paperwork that follows its size: a small task files nothing.
- **Coding,** with coding workers and harnesses directed by managers (`arc-coding`).
- **The operator stepping into any chat,** to change work while it is live, with the session's manager told what changed.
- **Colleagues** on their own Arc, sharing repos and talking through a room.
- **An ombudsman** anyone can tell anything about how the arc is run, and a review of its health now and then.
- **A journal** of what was done and decided, which tools and other applications can read.
- **Stopping and waking:** work stopped gently or halted at once, and a whole tree woken from one session, even a year on.
- **What only the operator can do,** a pairing code, a Vault grant, a sign-in, reaching them in the chat or by notification when they are away.

## When it earns its keep

There is no size below which Arc does not apply, only a point where the form earns its keep: work that needs planning and orchestration and may last weeks, months or years. A question stays a chat, and one piece of work with a helper (`delegate`) stays a chat: every level is one more hop for each decision. Arc is for any kind of work, coding being the first. It uses none of Jobs, which suits bounded work with an end. And it is not a set of rules held by code: its skills are guidelines with their reasons and a few hard rules, marked, and its agents are trusted, and left free to think.

**Once the operator has asked for an arc.** Nothing suggests one before that. Asked then to plan something with several parts, or work that will outlast one session, suggest the form to the operator before handing anything on, and wait. They may have a view on the shape, and a chat that has handed work on is already a manager without having agreed what it may decide.

**How a chat grows.** One step at a time, when the work asks for it, and it shrinks the same way.

- **On a yes** it pins `arc-common` and `arc-manager`, without also loading them, since a pinned skill is in its prompt from the next run, agrees a short directive with the operator, and writes the goal and the map from what was already said.
- **The first work to hand off** goes to a worker, and from then on the chat does none of it. Handing on needs no search: `teammate` starts, messages and moves sessions.
- **Several parts** get a division each, with its manager and a record keeper. A large task gets a planner of its own, for as long as it lasts.
- **Once there are managers,** an ombudsman, and a review of the organization's health now and then.
- **Several projects** get a management chat each, under the first.

## The skills

Each holds the detail of one part, with its why. Load one by name when its job starts.

- `arc-common`: what every session shares. Pinned to all but a record keeper, whose own skill stands alone.
- `arc-manager`: a manager's own job. Pinned to managers.
- `arc-planner`: planning one large task.
- `arc-record-keeper`: keeping a division's records.
- `arc-record`: the record, its layers and its repos of divisions.
- `arc-recovery`: stopping and halting, waking a stopped tree, a session that ended, and replacing one.
- `arc-reorg`: founding, moving, adding a manager, splitting, merging, cloning and closing a division.
- `arc-review`: the ombudsman and the health review.
- `arc-setup`: a large, deliberate start.
- `arc-team-room`: teams on other installations. Loaded only when an arc has them.
- `arc-harness`: for a harness working in an arc, such as Claude Code, linked from its instructions.

The arc skills cover organizing only. They build on Arc's skills for working with teammates, `delegate`, `orchestrating-parallel-agents`, `team-router` and `communication`, and add only what an organization needs. The skill for a kind of work sits beside them: for coding, `arc-coding`.
