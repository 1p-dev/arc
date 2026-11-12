---
name: arc-setup
parent: arc-manager
description: "Setting up a new arc in a Player One workspace, as the main chat: reading arc-overview first, whether the work is an arc at all, the arc's own folder with ARC.md and an arc-repo for each project, the top team and its goal written with the operator, how the arc reaches the operator (a notification channel checked, and their choice between the main chat and operator_notify), which agents the arc uses, the repositories, sign-ins and coding files of an arc that will code, the main chat's own directive, designing the plan with research handed to helpers, handing the planning conversation to the planner, and starting the ombudsman beside it, before the first manager. Load when the operator asks to start an arc."
tier: deferred
tags: [arc, setup, start, workspace, repository, arc-repo, directive, main-chat, planner, ombudsman, notification, operator]
metadata: { "player-one": { "emoji": "🏗️" } }
disable-model-invocation: true
---

# Setting up an arc

You're about to open a new office, and this chat will most likely run it as the main chat. Get the rooms right now, and everyone who joins later knows where things are.

Load `arc-overview` first, before you ask the operator anything: it holds what an arc is for, what it can do, the questions that fit one to its operator, and what to tell them they can do with it. *Why: an arc set up from its mechanics alone is the same office every time, whatever the operator needs.*

Then, is it an arc? An arc is for a project that needs substantial planning and orchestration and may run for weeks, months or years. A small standalone job is better done in an ordinary chat, or handed to a helper with `delegate`: the layers of an arc would cost more than the job. New work that is built together with an existing arc's projects belongs in that arc; work that is not gets an arc of its own.

This chat has no manager to pin things for it, so before anything else it loads the `arc` toolset with `exec`, `oc_context_usage` and `models` (`tools_load({ toolsets: ["arc"], tools: ["exec", "oc_context_usage", "models"] })`, which keeps them for the chat's life) and pins `arc-manager` and `arc-common` to itself (`pins`, `kind: "skill"`), without loading them as well. It builds nothing in that run: it asks the operator its first questions, below, and starts on the folder in its next run, with both skills in its prompt. *Why: a pinned skill is in your prompt from your next run and after every compaction, so a `skills_load` beside the pin is a second copy, and a folder built before then is built without their rules.* It also sets its own effort to high, once: `models({ action: "switch", thinkingLevel: "high" })`, or the highest level its model accepts if it refuses `high`; a change of model drops it, so set it again after one. *Why: this chat's turns are the arc's decisions, and an effort left to routing is chosen once, from whichever message happens to arrive first.*

An arc is a folder in the project's workspace, local to this installation, with `ARC.md` as its map and each project's arc-repo cloned inside it, laid out as `arc-repository` shows. Pins are read from the workspace of the session they are pinned to, so put the arc where every session in its tree reads the same workspace: the project's, with every agent the arc will use a member of the project. Build from this skill and `arc-repository`, not from another arc's folder: each arc is its own world, and copying another's setup copies its quirks.

**The research catalogue.** Make `research/INDEX.md` in the arc's folder now: the header `arc-repository` gives, and no entries. Link it from `ARC.md` with a line saying to read it before researching anything that takes more than a quick look. *Why: every team shares the one index, and a session that finds it in the map reads it before it searches the same ground again.*

**Projects and their arc-repos.** With the operator, name the projects the work breaks into. Each gets an arc-repo, and a team as soon as the plan names it, planning-only until it builds (`arc-new-team`); the top team's arc-repo holds the whole. A project that colleagues will work on needs a remote they can reach, and giving them access is the operator's to do. *Why: a repo is what another person's arc shares with this one, so what is shared is decided project by project.*

**Reaching the operator.** Look at what is configured, `operator_channel_config({ action: "get" })`, loaded with `tools_load` when it is not among your tools, and offer to send one test through the channel they rely on; send it (`action: "test"`, `channel`) only if they say yes, and ask them to say it arrived. With no channel beyond the app, recommend setting one up, Telegram, email or the like, as `communication` describes. Then ask how the arc should reach them: in this chat, by `operator_notify` when they are away, or both by urgency. Offer the pattern: a question is asked here with a `timer` set, and if no reply has come when it fires, it goes out with `operator_notify`; they choose the wait, and change it whenever they like. Write their answer in `ARC.md`, and in `managers.md` and `workers.md` too when they want what only they can do brought to them some other way than a notification from the session that meets it. *Why: a pairing code or an approval the operator never sees holds the tree for hours, and each operator works out their own way with their arc.*

**The ombudsman.** Every arc has one, a specialist in the top team beside the planner that any session can tell what needs mentioning, past its own manager (`arc-ombudsman`). Start it before the first manager, as `arc-new-team` adds a specialist, with the label `<arc name>-ombudsman`, its space `work/<that label>/`, `arc-ombudsman` beside `arc-worker` and `arc-common` in its skills, and `operator_notify` beside the usual tools. Its role directive names the top team's arc-repo, where it keeps its register, and anything the operator has said they want to hear from it; put its label in `ARC.md`. *Why: a session raises a concern only where it can reach someone outside its own line, and the ombudsman goes past this chat to the operator when this chat is the concern.*

The main chat sets the arc up and hands down; the team's own work, reading its sources and writing its decisions included, is the manager's. So a directive to a manager does not count or describe a space's files: that is the manager's inspection (`arc-manager`).

The main chat's own directive is short, since it is given in full after every compaction. It says what the project is, with a link to the plan; that this chat holds the big picture and is mainly for the operator's talk with the arc and for top-level decisions, from whatever level they come; what the operator wants to hear about, how soon, and what not; what the main chat may decide alone; that it brings the operator a result in a few lines with links, the detail left where they can open it, and batches its questions; that it keeps in its note a short list of what waits on the operator; that it accepts a result on its manager's report and the checker's verdict, without checking it again; that it answers how things stand from one level down; that it journals what it decides and hands down, and keeps no heartbeat; and the tone of the project. *Why: it is the one session that must not get lost, and a main chat without these lines re-checks results itself, answers from the sessions below its managers and writes the operator a page, all at the cost of the context it needs for the operator.* Pin it, with `ARC.md` and the file for your own note, once the operator agrees.

**Who does the work.** Ask the operator which agents this arc uses and for what, even when they leave the plan to you, in one message that holds three things: a short menu, a line each for the few agents `oc_agents_list` shows that fit this work and what each is for, with test and unrelated agents left out; your recommendation; and the directive you propose for this chat. A request to confirm one agent is not the question. Once they have answered, write it in `managers.md`, the operator's word to every manager, in a few lines: the agent for most work, any specialist agents and what each is for, and anything an agent must not be used for. *Why: the note speaks for the operator, and without one every session is started as this chat's own agent, which is built for talking to the operator.*

**Bringing existing work in.** If the operator already tracks this work somewhere, another repository, an issue tracker, a board or a document, ask where, and bring it in rather than starting from an empty plan. Hand the reading to a helper (with `exec` for a repository, or the installation's connector for a tracker): it lists what is there, and you and the operator decide what becomes a project, a plan, a team, tasks, decisions or `TODO.md` lines, and what is left behind. Keep a pointer to the source on what you import, and leave the source as it is unless the operator says to retire it. *Why: the operator's history is the best plan you will get, and a second copy nobody owns drifts.*

**When the arc will code.** Load `arc-coding`, settle with the operator what the checklist below lists, and write it into the two coding files as `arc-coding` describes them. *Why: a manager that does not know where the repositories are clones them again, and a coder that meets a missing sign-in mid-task has nobody there who can sign in.*

## Checklists

Setting up the arc
- [ ] `arc-overview` read, and `arc-manager` and `arc-common` in your prompt from the pins of an earlier run, before you build anything
- [ ] The arc's folder in the project's workspace with its `ARC.md`, and each arc-repo a repository of its own: `git -C <arc>/arc-repos/<name> rev-parse --show-toplevel` ends in that folder
- [ ] `research/INDEX.md` made, with its header and no entries, and linked from `ARC.md`
- [ ] The top team founded (`arc-new-team`), with its `goal.md` written with the operator
- [ ] A test of the notification channel offered, and sent only on a yes; how the arc reaches the operator asked and written in `ARC.md`
- [ ] The operator asked which agents to use, in one message with the short menu, your recommendation and this chat's proposed directive, and their answer written in `managers.md`; `workers.md` only if the operator has a word for every worker
- [ ] This chat's directive, `main.md` in the top team's folder, agreed by the operator and pinned with `ARC.md` and its note file, and this chat's effort set to high with `models`
- [ ] The operator told in plain words what they can do with the arc; your status line set, and the setup journaled and committed

When the arc will code
- [ ] Repositories in one folder, each indexed in Fold (`fold-api-projects`) and connected to the arc's project (`context-sources`, eight at most)
- [ ] git, `gh` (`github`) and the projects' other tools signed in, each checked with a command
- [ ] A coding agent, `agent_create({ agentId, name, domain: "coding", profile: "coding" })`, in the project and in the staffing note; no other skill is needed to create or start it
- [ ] The harnesses the operator wants set up and tested, each with its own skill, such as `claude-code-setup`
- [ ] Who may push, and where
- [ ] `coding-setup.md` for managers and `coders.md` for every coder written with the operator
- [ ] Each repository is inspected, as `arc-manager` says of any space, and its directive written, by the manager whose part is code before coding starts there (`arc-coding`); setup records only where its rules are

From design to the first manager
- [ ] Your memory searched for what this operator and earlier projects have taught
- [ ] Existing work the operator tracks elsewhere brought in, with a pointer to its source
- [ ] The plan designed with the operator, with research handed to helpers that bring back a short answer, and what is worth keeping filed in the arc's `research/` (`arc-common`)
- [ ] The planner added to the top team (`arc-new-team`), and the planning conversation written into its space as a file: what the operator asked for, what you decided together and why, what is still open
- [ ] The ombudsman added beside it, with `operator_notify` among its tools, and its label in `ARC.md`
- [ ] Compacted once the planner has it
- [ ] A manager added for each project the plan names (`arc-new-team`), planning-only where it will not build yet
