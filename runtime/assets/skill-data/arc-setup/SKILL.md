---
name: arc-setup
parent: arc-manager
description: "Setting up a new arc in a Player One workspace: the starting folder layout (README.md, git/, work/, private/ with the directives), several arcs side by side, the arc repository's top level, the main chat's directive written with the operator, making this chat the main chat, and the first manager. Load when the operator asks to start an arc."
tier: deferred
tags: [arc, setup, start, workspace, layout, repository, directive, main-chat]
metadata: { "player-one": { "emoji": "🏗️" } }
disable-model-invocation: true
---

# Setting up an arc

You are about to open a new office, and this chat will most likely run it as the main chat. Get the rooms right now, and everyone who joins later knows where things are.

An arc is a folder in a Player One workspace. This layout is a good place to start, not a rule: shape it to the project.

```
<arc>/
  README.md              the overview: what the arc is for, and where things are
  git/                   the arc repository, bound to its remote
  work/                  the agents' workspace
  private/               files for this installation only; never pushed or shared
    directives/
      main.md            the main chat's own directive
      main/managers.md   the main chat's shared directive for the managers below it
      main/workers.md    only when workers sit directly below it
      <label>.md         each manager's own directive
      <label>/managers.md, <label>/workers.md   its two shared ones
```

Agents work in `work/`, so nothing they leave lying about lands in the record. A worker's directive is its task file in `git/`. One workspace can hold several arcs side by side, each with the same layout: `arc1/`, `arc2/`. Each keeps to its own folder: its sessions, this chat included, read and write only inside it unless a directive says otherwise.

Pins are read from the workspace of the session they are pinned to. Put the arc where every session in its tree reads the same workspace: the project's, when the chats are in a project, with every agent the arc will use a member of it. Write its files with `exec` or the `workspace_*` tools; plain `write` and `edit` put a relative path in your agent's own workspace, where a pin cannot find it.

## Steps

Load your tools first: `tools_load` with `toolsets: ["arc"]` and `tools: ["exec"]`.

1. **Agree the basics with the operator:** the arc's name and what it is for, and the repository's remote, or whether to create one.
2. **Make the folder,** then, from inside it, clone the remote into `git/`, or make `git/` and run `git init` in it when there is no remote. Before you call it done, check where it landed: `git -C <arc>/git rev-parse --show-toplevel` must end in `<arc>/git`.
3. **Create the repository's top level,** which is the main chat's part, laid out as `arc-repository` says (load it). Commit and push. A project that shares a repository with others is a folder in it with the same shape.
4. **Write `README.md`:** what the arc is for, where its repository lives, and the layout as you have shaped it.
5. **Write the main chat's directive with the operator,** in `private/directives/main.md`, and have the operator agree it. It says what the project is, with a link to `PLAN.md`; that the main chat holds the big picture and hands the rest down; what the operator wants to hear about, how soon, and what not; what the main chat may decide alone; and the tone of the project. Keep it short: it is read in full after every compaction.
6. **Make this chat the main chat,** unless the operator chooses another. Load `arc-manager` for its life (`skills_load` with `persistent: true`), then pin its directive to it: `teammate`, `action: "pin"`, `pinnedFiles: ["<arc>/private/directives/main.md"]` and no `label`. The main chat has no creator, so it pins itself. Do it in your reply to the operator's agreement: a chat pins itself only on a turn the operator sent.
7. **Design the plan with the operator** in `PLAN.md`, sending research to helpers, then break it into steps.
8. **Create the first manager:** load `arc-new-manager` and follow it.
