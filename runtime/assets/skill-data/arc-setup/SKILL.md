---
name: arc-setup
parent: arc-manager
description: "Setting up a new arc in a Player One workspace, as the main chat: whether the work is an arc at all, the arc's folder and its repository, the top team and its goal written with the operator, the main chat's own directive, designing the plan with research handed to helpers, and handing the planning conversation to the planner before the first team. Load when the operator asks to start an arc."
tier: deferred
tags: [arc, setup, start, workspace, repository, directive, main-chat, planner]
metadata: { "player-one": { "emoji": "🏗️" } }
disable-model-invocation: true
---

# Setting up an arc

You're about to open a new office, and this chat will most likely run it as the main chat. Get the rooms right now, and everyone who joins later knows where things are.

First, is it an arc? Arc is for a project that needs substantial planning and orchestration and may run for weeks, months or years. A small standalone job is better done in an ordinary chat, or handed to a helper with `delegate`: the layers of an arc would cost more than the job. New work that is built together with an existing arc's projects belongs in that arc; work that is not gets an arc of its own.

This chat has no manager to pin things for it, so before anything else it loads the `arc` toolset (`tools_load`, which keeps it for the chat's life) and pins `arc-manager` to itself (`pins`, `kind: "skill"`). *Why: the router's rules then already hold for the first research you hand down.*

An arc is a folder in the project's workspace, laid out as `arc-repository` shows, with the reason for each part. Pins are read from the workspace of the session they are pinned to, so put the arc where every session in its tree reads the same workspace: the project's, with every agent the arc will use a member of the project. Build from this skill and `arc-repository`, not from another arc's folder: each arc is its own world, and copying another's setup copies its quirks.

The main chat's own directive is short, since it is given in full after every compaction. It says what the project is, with a link to the plan; that this chat holds the big picture and is for the operator's talk with the arc and for top-level decisions; what the operator wants to hear about, how soon, and what not; what the main chat may decide alone; that it accepts a result on its manager's report and the checker's verdict, without checking it again; that it answers how things stand from one level down; and the tone of the project. The last three are there because a main chat without them re-checked results itself and answered from the sessions below its managers, both at the cost of the context it needs for the operator.

## Checklists

Setting up the folder
- [ ] The arc's folder in the project's workspace, and `git/` a repository of its own: `git -C <arc>/git rev-parse --show-toplevel` ends in `<arc>/git`
- [ ] `README.md` says what the arc is for and where things are
- [ ] The top team's folder, with its `goal.md` written with the operator
- [ ] `managers.md` and `workers.md` written only if the operator has a word for every session
- [ ] This chat's directive in the top team's `directives/`, agreed by the operator and pinned to this chat (`kind: "file"`) in your reply to that agreement, since a chat nothing created pins for itself only on a turn that carries the operator's authority
- [ ] Your status line set, and the setup journaled and committed

From design to the first team
- [ ] Your memory searched for what this operator and earlier projects have taught
- [ ] The plan designed with the operator, with research handed to helpers that bring back a short answer, and what is worth keeping filed in `research/`
- [ ] The planner started in the top team (`arc-new-team`), and the planning conversation written into its space as a file: what the operator asked for, what you decided together and why, what is still open
- [ ] Compacted once the planner has it
- [ ] The first team created with `arc-new-team`
