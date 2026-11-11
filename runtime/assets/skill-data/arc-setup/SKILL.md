---
name: arc-setup
parent: arc-manager
description: "Setting up a new arc in a Player One workspace, as the main chat: whether the work is an arc at all, the arc's folder and its repository, the top team and its goal written with the operator, which agents the arc uses, the repositories, sign-ins and coding files of an arc that will code, the main chat's own directive, designing the plan with research handed to helpers, and handing the planning conversation to the planner before the first manager. Load when the operator asks to start an arc."
tier: deferred
tags: [arc, setup, start, workspace, repository, directive, main-chat, planner]
metadata: { "player-one": { "emoji": "🏗️" } }
disable-model-invocation: true
---

# Setting up an arc

You're about to open a new office, and this chat will most likely run it as the main chat. Get the rooms right now, and everyone who joins later knows where things are.

First, is it an arc? An arc is for a project that needs substantial planning and orchestration and may run for weeks, months or years. A small standalone job is better done in an ordinary chat, or handed to a helper with `delegate`: the layers of an arc would cost more than the job. New work that is built together with an existing arc's projects belongs in that arc; work that is not gets an arc of its own.

This chat has no manager to pin things for it, so before anything else it loads the `arc` toolset with `exec`, `oc_context_usage` and `models` (`tools_load({ toolsets: ["arc"], tools: ["exec", "oc_context_usage", "models"] })`, which keeps them for the chat's life) and pins `arc-manager` and `arc-common` to itself (`pins`, `kind: "skill"`), without loading them as well. It builds nothing in that run: it asks the operator its first questions, below, and starts on the folder in its next run, with both skills in its prompt. *Why: a pinned skill is in your prompt from your next run and after every compaction, so a `skills_load` beside the pin is a second copy, and a folder built before then is built without their rules.* It also sets its own effort to high, once: `models({ action: "switch", thinkingLevel: "high" })`, or the highest level its model accepts if it refuses `high`; a change of model drops it, so set it again after one. *Why: this chat's turns are the arc's decisions, and an effort left to routing is chosen once, from whichever message happens to arrive first.*

An arc is a folder in the project's workspace, laid out as `arc-repository` shows, with the reason for each part. Pins are read from the workspace of the session they are pinned to, so put the arc where every session in its tree reads the same workspace: the project's, with every agent the arc will use a member of the project. Build from this skill and `arc-repository`, not from another arc's folder: each arc is its own world, and copying another's setup copies its quirks.

The main chat's own directive is short, since it is given in full after every compaction. It says what the project is, with a link to the plan; that this chat holds the big picture and is mainly for the operator's talk with the arc and for top-level decisions, from whatever level they come; what the operator wants to hear about, how soon, and what not; what the main chat may decide alone; that it brings the operator a result in a few lines with links, the detail left where they can open it, and batches its questions; that it accepts a result on its manager's report and the checker's verdict, without checking it again; that it answers how things stand from one level down; that it journals what it decides and hands down, and keeps no heartbeat; and the tone of the project. *Why: it is the one session that must not get lost, and a main chat without these lines re-checks results itself, answers from the sessions below its managers and writes the operator a page, all at the cost of the context it needs for the operator.* Pin it, and with it the file for your own note, once the operator agrees.

**Who does the work.** Ask the operator which agents this arc uses and for what, even when they leave the plan to you, in one message that holds three things: a short menu, a line each for the few agents `oc_agents_list` shows that fit this work and what each is for, with test and unrelated agents left out; your recommendation; and the directive you propose for this chat. A request to confirm one agent is not the question. Once they have answered, write it in `managers.md`, the operator's word to every manager, in a few lines: the agent for most work, any specialist agents and what each is for, and anything an agent must not be used for. *Why: the note speaks for the operator, and without one every session is started as this chat's own agent, which is built for talking to the operator.*

**Bringing existing work in.** If the operator already tracks this work somewhere, another repository, an issue tracker, a board or a document, ask where, and bring it in rather than starting from an empty plan. Hand the reading to a helper (with `exec` for a repository, or the installation's connector for a tracker): it lists what is there, and you and the operator decide what becomes the plan, what becomes a team, what becomes tasks, decisions or `TODO.md` lines, and what is left behind. Keep a pointer to the source on what you import, and leave the source as it is unless the operator says to retire it. *Why: the operator's history is the best plan you will get, and a second copy nobody owns drifts.*

**When the arc will code.** Load `arc-coding`, settle with the operator what the checklist below lists, and write it into the two coding files as `arc-coding` describes them. *Why: a manager that does not know where the repositories are clones them again, and a coder that meets a missing sign-in mid-task has nobody there who can sign in.*

## Checklists

Setting up the folder
- [ ] `arc-manager` and `arc-common` in your prompt, from the pins of an earlier run, before you build anything
- [ ] The arc's folder in the project's workspace, and `git/` a repository of its own: `git -C <arc>/git rev-parse --show-toplevel` ends in `<arc>/git`
- [ ] `README.md` says what the arc is for and where things are
- [ ] The top team founded (`arc-new-team`), with its `goal.md` written with the operator
- [ ] The operator asked which agents to use, in one message with the short menu, your recommendation and this chat's proposed directive, and their answer written in `managers.md`; `workers.md` only if the operator has a word for every worker
- [ ] This chat's directive, `main.md` in the top team's `directives/`, agreed by the operator, and pinned to this chat with its note file
- [ ] This chat's effort set to high with `models`
- [ ] Your status line set, and the setup journaled and committed

When the arc will code
- [ ] Repositories in one folder, each indexed in Fold (`fold-api-projects`) and connected to the arc's project (`context-sources`, eight at most)
- [ ] git, `gh` (`github`) and the projects' other tools signed in, each checked with a command
- [ ] A coding agent, `agent_create({ agentId, name, domain: "coding", profile: "coding" })`, in the project and in the staffing note
- [ ] The harnesses the operator wants set up and tested, each with its own skill, such as `claude-code-setup`
- [ ] Who may push, and where
- [ ] `coding-setup.md` for managers and `coders.md` for every coder written with the operator, and committed

From design to the first manager
- [ ] Your memory searched for what this operator and earlier projects have taught
- [ ] Existing work the operator tracks elsewhere brought in, with a pointer to its source
- [ ] The plan designed with the operator, with research handed to helpers that bring back a short answer, and what is worth keeping filed in `research/`
- [ ] The planner added to the top team (`arc-new-team`), and the planning conversation written into its space as a file: what the operator asked for, what you decided together and why, what is still open
- [ ] Compacted once the planner has it
- [ ] The first manager added with `arc-new-team`
