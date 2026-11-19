---
name: arc-setup
description: "Experimental, pre-release: not for production use yet. A large, deliberate start of an arc by a setup session apart from it, which interviews the operator, judges whether an arc is needed, proposes the layout, builds it, primes each position and ends, with checklists for the interview, the layout, the agents and the operator's reach, the building, and the hand-over. Load when the operator asks for an arc to be set up; a chat that grows into an arc needs none of it."
tier: deferred
tags: [arc, setup, start, interview, layout, import, division, position, agents, directive, management-chat, memory, standing-word, operator, notification, vault, colleagues, checklist]
metadata: { "player-one": { "emoji": "🏗️" } }
disable-model-invocation: true
---

# Setting up an arc

**Experimental, pre-release: not for production use yet.** An arc is made only where the operator asked for one; never suggest one, or turn other work into one, on your own.

Welcome to the team. Your job is to set up an arc so that it starts right, then step aside. Most arcs grow from a chat (`arc-router`); this is for a large, deliberate start. You are a session apart from the arc you build: you interview the operator, build what is needed, prime each position with what it needs, and end, leaving the operator a fresh management chat that carries none of the building. The shape is theirs to design, and their history is the best plan you will get. Settle now what only the operator can do, since later each of those holds the tree until they are reached.

- **Know Arc before you ask anything.** Read `arc-router` in depth, then the skill for each part you shape, loaded once, when you reach that part: you have to judge a shape from the operator's needs, and from the mechanics alone every arc comes out the same.
- **Ask about their work, never about Arc's mechanics,** and tell them what an arc can do in plain words, as choices.
- **Judge from the answers, not from a count.** For one piece of work, say plainly that a chat is enough and can grow later. Otherwise propose the layout, and build only once they confirm it: a layout built before agreement is undone.
- **Bring in what they already have,** from other tools and other ways of working. A helper reads their tracker, repo or board and lists what is there, as all research goes to a helper that returns the answer; you and the operator decide what becomes a project, a plan, a division, a task, a decision or a `TODO.md` line, and what is left behind.
- **Make a division for each part now,** even one not built yet, so that all the plans are in one managed place. An idle division costs nothing, and needs no live manager until something touches its work.
- **The skills carry the default way work moves** (`arc-common`), so a directive holds only what this division or this operator does differently. Ask what a division needs beyond the default, a second check on everything it ships, say, and write only that: a process copied into every directive is paid for after every compaction, and the copies stop matching.
- **Start none of the staff.** The management chat starts them on its first turn, from each `roles.md`: it cannot take over sessions you started, so what lasts is what a fresh session can start from.
- **A kind of work brings its own part of setup,** in its own skill: `arc-coding` for code.

## Checklists

The interview, its questions sent on their own
- [ ] What they are starting, and what finished looks like
- [ ] How big it will get: how many parts, sites or events run side by side, and for how long
- [ ] Who else works on it, which settles which repos need a remote and which divisions get a room; access to a repo is the operator's to give
- [ ] What they already have elsewhere, and the chats they already work in
- [ ] Where finished work goes, with any limits on deadlines or approvals
- [ ] Which agents exist, and which must be designed first, with their profiles, skills, access and keys
- [ ] Models and spend: which models, how much, any limits, for the arc's model plan

The layout, in the next message
- [ ] A chat, a helper or a job offered where one piece of work is all it is
- [ ] Otherwise the divisions, their managers and the specialists, with a rough size, as choices
- [ ] Which project it belongs in: its own for a separate domain, asked before making one, or an existing one; this chat moved there before building, since pins, journal reads and moves keep to one project
- [ ] Who fills each position: the agents that could fit, with your recommendation, never one agent to confirm; each distinct role an agent of its own, since an agent's memory is about its role
- [ ] The management chat's directive shown beside that question, marked agreed only once they answer
- [ ] What they keep for themselves, by kind of change: ask first, tell me after, or just do it within limits
- [ ] Confirmed before anything is built

The management chat's directive
- [ ] What it may decide without the operator, and how the operator wants to be reached
- [ ] Anything particular to this operator beyond what `arc-manager` already says of the management chat, and nothing it says
- [ ] Short, since it comes back whole after every compaction

Reaching the operator, and what only they can do
- [ ] The arc's memory space chosen or created with them, connected to the project, and its slug and source in `ARC.md`: setup is not finished without it
- [ ] How the arc reaches them: in the management chat, by notification when they are away, or both by urgency; and the pattern of asking with a timer, then notifying
- [ ] What is configured looked at, a test offered and sent on a yes, and its arrival confirmed; with no channel, one recommended
- [ ] Whether the ombudsman may use `operator_notify`, since a report about the management chat cannot go through it, written in the ombudsman's directive
- [ ] Where a health review's page goes: to a senior manager, or to them
- [ ] What the arc's parts will need from the Vault, as one list, put to them once while they are here: each item, the agent that will use it, and why

Building
- [ ] A source they keep using linked, with nothing copied; one being retired moved in once, with a pointer left in the old place, so every fact has one home
- [ ] A chat they already work in left as it is: bringing it into a division is theirs to do
- [ ] Each arc-repo a repository of its own, `git init` where there is no remote, checked with `git -C <arc>/arc-repos/<name> rev-parse --show-toplevel`; one that serves a code repository is best named after it with `-arc` on the end, as `nameofrepo` and `nameofrepo-arc`, so a list of repositories shows the two side by side, and one that already has a name keeps it
- [ ] Each arc-repo given its README, `AGENTS.md` and `CLAUDE.md` when it is made (`arc-record`), so whoever opens it from outside the arc knows what it is and how to ask
- [ ] Each division's folder primed (`arc-record`): its README, goal, roles, a record keeper among its positions, its filing rules where it files in a way of its own, each position's directive naming the memory spaces it saves to and searches, and the plan as the interview left it; each division's memory space made on the main agent (`memory_system_create`)
- [ ] Agents that had to be designed created, each with a memory and an avatar of its own (`avatar-pool`), the record-keeper agent among them, since every division starts one
- [ ] The operator's standing word in `managers.md` and `workers.md`, each absent or very short: their tone, what they keep, and the model plan
- [ ] `ARC.md`: the repos, the arc's memory space, each division's line, the ombudsman's label, and how the arc reaches them; where colleagues work on it, the name the arc's team goes by

Handing over
- [ ] A notification prepared that opens the management chat (`operator_open_chat`)
- [ ] Its prompt tells it to pin `arc-common`, `arc-manager`, its directive and `ARC.md` to itself, since nobody pins for a chat no session started
- [ ] Its prompt says the arc's folder is in the project's workspace, its agents are members and the chat is filed there, since the notification names no project
- [ ] The operator told that they approve the arc once, from the management chat, and its agents then act on the briefs and directives pinned to them
- [ ] Then you end
