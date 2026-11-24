---
name: arc-coding
parent: arc-manager
description: "Experimental, pre-release: not for production use yet. Directing coders in an arc, so that a manager can set a proper directive for one: the two kinds of coder (one of Player One's own agents on the coding profile, and a coding harness such as Claude Code or Codex) and when to choose which, checking Fold before a repository is cloned, what is particular to inspecting a repository before its first coder (the rule for any space is in `arc-manager`), a worktree for each coder, what a coder's brief holds, starting each kind and prompting a harness again, putting coders' work together and having it checked, and what the two company-wide coding files, coding-setup.md and coders.md, hold. Load when your part of the plan is code, before you hand any of it down, and at setup when the arc will code."
tier: deferred
tags: [arc, coding, coder, code, repository, worktree, git, harness, team, area, claude-code, codex, fold, push, merge]
metadata: { "player-one": { "emoji": "💻" } }
disable-model-invocation: true
---

# Directing coders

**Experimental, pre-release: not for production use yet.** An arc is made only where the operator asked for one; never suggest one, or turn other work into one, on your own.

You don't code here, and your coders don't need telling how: one of Player One's agents on the coding profile knows the craft and carries the house rules for it (`coding-best-practices`), and a harness such as Claude Code knows the craft too. What neither can know is which repository, which working copy is its own, how its work will be checked, and what it may do without asking. Telling it that, briefly, is your job. This skill adds to `arc-manager`, and to how work moves in `arc-common`. Whoever asks for a task says what is wanted, first-hand. What follows is what you give a coder that no asker can: its working copy, the repository's rules and what it may do.

`coding-setup.md` says what is set up here, and `coders.md` is the operator's word to every coder; both sit at the arc's root, and the last section says what each holds. What you need and neither says goes up as a request, since only the operator and the main chat change them.

## Two kinds of coder

- **A coding worker** is one of Player One's own agents on the coding profile: a few file and shell tools and almost no prompt, so it is cheap to start and spends its context on the code. It is a worker like any other here: its task is pinned, it journals, it shows in the tree, you can message it while it works, and a stop or a halt reaches it.
- **A harness** is a harness agent (`claude`, `codex`, or one made on Claude Code, Codex or another harness `acp-router` lists): a separate coding program on its own provider's models, built for long work across many files. It is a powerful program, trusted and not crippled: it keeps its own tools and its own permission mode, and inside its area it runs its own team, with its subagents, its worktrees and its own messaging. Arc sees it as one position under you, and does not mirror or police the sessions inside it. It is not a worker: it is a management system of its own, which you trust with a whole area as a manager is trusted with a division. Its contract is thin: in, its brief, its repository and its keys; out, a report to you when it needs one (`manager_respond`), and its journal; and your messages to it. Like any worker it is told who else is on what, and it messages a sibling or any session of its arc itself (`teammate` on the Player One MCP).

**Which to choose.** A piece you can describe and check in one sitting goes to a coding worker: a fix, a function to a spec, a change in a few files, a check, putting branches together. A whole area, a repository or a feature, goes to one harness, when `coding-setup.md` says one is ready: one for the area, never one for each task or worker, since it splits and coordinates the work inside with its own team, and every extra harness is overhead. *Why: a harness holds a big codebase better, and a coding worker is the one you can watch and steer.*

## Repositories and worktrees

- **Before a repository is cloned or created, check whether it exists already.** `coding-setup.md` lists the ones the arc knows. For any other, `context_search({ action: "sources" })` lists what Fold indexes here (`action: "sync"` first when one was indexed just now). A repository indexed there is already known here: find out where its working copy is, through your manager if need be, and use that one, or clone it once into the one place when this machine has none. *Why: a second clone drifts from the first, and work lands in a copy nobody else reads.*
- **Code repositories live in the one place `coding-setup.md` names,** apart from the arc-repos, which hold the record. A new one goes there, and your manager gets a line, so that the file and Fold learn of it. *Why: a repository cloned wherever a session happened to be is one the next session cannot find.*
- **Each coder gets a worktree and a branch of its own;** a harness gets its area's, and makes its own inside for its team. Make it before the start, one `git worktree add` where `coding-setup.md` says worktrees go, or in the coder's space when it says nothing, and name it in the brief by absolute path. A harness's goes inside its home instead, since a harness agent starts only in its home or a folder in it (below). *Why: two sessions in one working copy overwrite each other's uncommitted files and commit each other's half-done work, and neither notices.*

## Inspecting a repository before its first coder

A repository is a space like any other, so `arc-manager`'s rule for a space comes first: inspect it, then write its workers' directive from the report. What code adds:

- **Who inspects.** A `delegate` helper (`arc-manager`) started as the coding agent from the staffing note, with no task, pins or worktree; a harness is for long builds. *Why: nothing of the reading outlasts the directive, and the coding agent is cheap and already reads a repository's rules.*
- **What it reports,** beside what the rule asks: where the starting files are (`CLAUDE.md`, `AGENTS.md`, READMEs, at the root and in the directories coders will work in), and any irregular file about coding practice, testing, publishing, releases or deploys, branches and pushes, or how reviews are done (`CONTRIBUTING`, `docs/`, dev skills, runbooks, CI workflows), each with what it governs.
- **The directive** is `space-<repository>.md` in your division's folder (`arc-record`), pinned to every coder on the repository beside `coders.md`, and a harness's directive names it. Another division may have written one already, in its own folder: pin that.

For example:

```
# Coding in shop-api

- Read CLAUDE.md first; it points into docs/dev/. Where this note and those files differ, they win.
- Checks: docs/dev/testing.md. Reviews and pushes: CONTRIBUTING.md. Releases and deploys: docs/release.md; they are not yours, so report that a change needs one.
- If any of this is wrong or out of date, say so in your report.
```

## What a coder's brief holds

What is wanted comes from whoever asked. For code you add a brief of your own, in the coder's space, since paths and permissions are this arc's own and no asker knows them.

**A brief says what, never how** (operator rule). It gives what is wanted and why, in product terms, and what was found (measurements, symptoms, the operator's words). It names no design, no files to start from and no mechanism to use: the coder works that out from the repository, memory first, and tells you in a line what already exists before it codes.


- **Repository and worktree:** the repository, the worktree's absolute path, its branch, and what the branch started from.
- **Its rules:** where the repository's `AGENTS.md` and `CLAUDE.md` are. A coding worker's role tells it to read both. A harness loads by itself only the one its maker chose (Claude Code `CLAUDE.md`, Codex `AGENTS.md`), so name the other for it.
- **Memory:** each space it must read, the repository's code index first, by the name it is searched by, each with one thing known to be in it, such as the repository's `AGENTS.md`. Search each yourself first and see that thing come back: a harness searches as you do, so a space that fails for you fails for it. *Why: a space that is not attached answers nothing, and a coder that cannot see the code or its decisions codes blind.*
- **How the work is checked:** the commands that must pass, taken from the repository's own rules, and that a session other than the author will check it.
- **Which lock, when:** the shared things this work touches that `coding-setup.md` says take a lock, such as the test runner or a deploy target, named as `arc-manager` says. A harness takes, waits for and releases its own with `lock`, as any worker does; a grant or a time-out reaches it as a prompt tagged as Arc's system notice, after the turn it is in. *Why: two coders' test runs on one runner each fail for the other's reasons.*
- **What it may do.** Inside its own worktree the brief is the confirmation, for deleting and resetting too. Say whether it pushes, as `coding-setup.md` allows; unless it does, the work stays as commits on its branch. Anything outside its worktree comes to you first. *Why: nobody is watching a coder, so one that waits to be asked waits for good, and one that reaches outside its lane breaks someone else's work.*

## Starting, and what comes back

**A coding worker** starts exactly as `arc-manager` starts a worker, as the coding agent the staffing note names, with `coders.md` and the repository's directive pinned beside its task and brief. It reports with `teammate_send`, the send-only tool a coding agent holds in `teammate`'s place; the `arc` toolset on that start carries it too. Each start is a new chat of the same agent, so one coding agent serves many coders at once; the main chat creates them at setup.

**A harness** is a harness agent started with `teammate` start in its area's worktree, which you make inside its home first:

1. **Its home:** `oc_agents_list({ agentId: "<the harness agent>" })`; its `harness.home` is the home's absolute path. The roster lists your project's agents only: for a harness agent it does not list, see below.
2. **The worktree,** one per area, in a folder of the home named for the area: `git -C <the repository> worktree add <home>/<area folder> -b <its branch> <what it starts from>`.
3. **The start,** with the folder relative to the home and your directive as `message`:

```
teammate({ action: "start", agentId: "claude", folder: "<area folder>", label: "<its label>",
           title: "<a few words>", message: "<the directive>" })
```

*Why: every session of a harness agent starts in its home, where its own instructions are, and `folder` takes only a folder inside it.* One harness agent serves several areas at once, each start a new chat of it in its own folder. A harness agent the operator set to a paired computer shows no `home` (its `harness.machine` names the computer), starts in its own folder on that computer and takes no `folder`: its brief names the repository and the branch, and it makes its worktree there itself.

**A harness agent your roster does not list** (one outside your project) starts by its id all the same, and the start's answer says where: `home`, and `folder`, the absolute folder its session started in. So start it in its home with a first `message` asking it to wait for its directive, make the worktree in that `home` as in step 2, then send the directive with `teammate` send, naming the worktree's absolute path as the folder it works in. *Why: nothing you hold shows another project's agent's home before it starts, and a session's folder is fixed at its start.*

It is your worker, in your division, in a chat under yours that the operator can open. Name a `model` and `effort` only as for any start, from the model plan: the model one of the agent's list, the effort one of the levels its harness takes for that model (a refusal lists either), and the session starts on them. Without them it runs on the agent's defaults.

- **Brief it as you would a lead engineer, then let it work.** Keep its instructions simple: a few lines giving its area, the goal and why, and what done looks like, then the links it reads first, each by absolute path: its task and brief, `coders.md` and the repository's directive. Its first prompt already sends it to `arc-harness`, the basics of the arc for any harness, so you do not. The task and brief hold the rest: what must pass, whether it pushes, what comes to you first, and that it may run its own team. Then read its reports and answer its questions, and do not micromanage it. *Why: a harness has no pins and its working directory is the worktree, so the directive is all it is given; and it organizes its own work better than you can from outside.*
- **A key it needs is a file.** Ask the operator for it as the arc's pre-flight list does, for the harness agent (`vault-use`: `access_request`, `access: "file"`, `principalType: "harness"`, `principalId` its id), then name it as `vault:{item-id}` in `keys` on the start. The directive says what the key is for, never what it is. *Why: a key written into a directive or a message would sit in two transcripts.*
- **What comes back.** While it works it may report or ask you something with `manager_respond`, which reaches your chat as a teammate's message; answer with `teammate` send. Its result comes the same way, with `manager_respond`, when it is done: nothing returns by itself when its turn ends, only a failure or a timeout, which Arc reports.
- **When the work is not good enough, prompt it again in the same session:** `teammate({ action: "send", label, message })`. To stop or redirect it now, `oc_subagents` `steer` cuts its step off; a send may wait for the step to end. More work in the same area goes to the same harness, and a new area gets a new one. *Why: it still holds everything it read.*
- **It takes your sends as its manager's.** Its first prompt names you as its manager, and each send from you reaches it tagged "From your manager", so it acts on them as on its directive; a message from any other session reaches it as a teammate's.
- **What anyone else wants from it comes through you,** since it takes only its manager's word as an instruction: put it to the harness in the asker's own words. When its area is confirmed, hand the record keeper its report and where its work is, since its report reaches only you.
- **A coder that reports a memory space not working waits for your explicit word.** Fix it, by attaching the space to the project or asking the main chat, search it again yourself, then tell the coder in so many words to go on. Going on without that space is the operator's call, asked through the main chat. *Why: a coder without the code's memory repeats old mistakes and misses the helpers and decisions already made.*
- **Halt it at once** with `oc_subagents({ action: "kill", target: "<its label>" })`: its running turn ends, it keeps its session, and your next message resumes it. A halt above it does the same (`arc-recovery`). A stop or halt counts only once its own transcript or journal confirms it. It is never replaced under its label: prompt it again, or give a new area a new label.
- **It journals for itself,** as itself in your division, at the pace you set: its start, real progress, and its end with the files it changed, its team's work included, as the Player One MCP tells it to. Ask for it outright in your instructions, a journal entry at its start and one at its end at the least: a harness that is set no pace may write none.

## Putting it together, and checking

- **Putting several coders' branches together is a task for a worker,** in a worktree of its own: which branches, onto what, in what order, who settles a conflict (the authors are its siblings), and what must pass afterwards. *Why: a merge is work, and one made in your own chat goes unchecked.*
- **Full runs are batched, and a manager schedules them, never a coder,** periodically and when needed. A coder runs only its light checks, then waits for the next batch. The manager pools the waiting changes into one full run on main plus those changes, and everyone watches that one run; on a failure, the batch is split to find the cause. A newer push replaces its older queued entry, and a result for the same version is reused. One manager owns the queue for an installation, so areas don't line up runs back to back: Ops, where the arc has it (`arc-setup`), whom coders and area managers ask for a run slot or a deploy, never starting their own. A skill, doc, directive or other non-code change gets no run and no test suite: a read, a format or build check only if the repo's tooling requires one, then merge. *Why: one pooled run is much faster than a queue.*
- **Checks are sized as `arc-manager` says:** a small, contained change gets its own surface's checks and one look. Work others build on is checked by a session that did not write it: it runs the repository's checks itself, in a worktree at the commit, reads the change against the task, and reviews it the way the repository asks where its directive says how. Work that touches files, paths, links, secrets, permissions or grants is attacked too: the checker tries to break it, and the hostile tests it writes land with the change. A coder of the other kind makes a good checker. Fixes go back to the author, a harness in its same session. *Why: an author's own green run proves only what the author thought to test.*

## The two coding files

The main chat writes both with the operator when the arc will code (`arc-setup`).

**`coding-setup.md`** says what is set up and where, a line or two each: the folder repositories live in; each repository with its path, remote, main branch, Fold source (attached to the project its coders work in, and checked by a search that finds its `AGENTS.md`) and where its rules are; where worktrees go and how branches are named; the tools the projects use and whether each is signed in, by account and never by token; which harnesses are ready; who may push, where to, and how work reaches the main branch; the shared things that take a lock, each by its lock's name (the test runner, a deploy target, a machine's seats); and the house conventions a manager must pass on that no repository's own rules state. A manager whose part is code has it pinned.

**`coders.md`** is short, since every coder carries it, and it stands alone, since a harness has none of Arc's skills. Start from this and add the operator's own conventions:

```
# Coders

The operator's word to every session that writes code in this arc.

- Your worktree is your lane. Your brief names it and its branch. Change files only there: every other working copy and every shared branch is someone else's.
- The repository's rules come first. Read its AGENTS.md and CLAUDE.md, at its root and in the directory you work in, before you change anything.
- **Before any work, get up to speed with the repository. No exceptions, whatever your brief says.** (1) Memory first (Fold, or memory spaces): find every memory space or memory system that has indexed this repository, and any planning repository for it such as its arc repo, and search them from at least three angles: how the repository works, and what already does what you are asked. (2) Then the repository: read its AGENTS.md, CLAUDE.md and files of that kind in full, and follow them; then decide carefully what else the work needs read (READMEs, the docs your searches point to, the code with `git grep`), not everything. (3) Before you write any code or plan, tell your manager, in a line, what already exists for this (file and name, or none, with the searches you ran) and whether you will reuse it, extend it or build new, and why. If a memory space your brief names errors or comes back empty, stop and report it to your manager: which space, and what you searched. Go on only when your manager tells you to, in so many words.
- Your brief is your confirmation. Inside your worktree, do what the task needs without asking, deleting and resetting included: nobody is watching for a question. What reaches outside it, a push, a shared branch, an install on the machine, a remote service, you do only when your brief says so; otherwise report it and leave it.
- No secret's value in a file, a commit or a message.
- Commit as you go, on your branch, with your task's id in each message when it has one, so that git says who changed what.
- Check your work the way your brief says before you report, and attack it: how could it be abused? Test that too.
- Claim only what you checked: write the report or pull request description after your last commit, name the test or code behind each guarantee, say what you did not check, and read it again after a rebase or a merge.
- A shared thing your brief names a lock for, you take with `lock` before you use it, with a reason and the shortest expiry that covers the step, and release the moment the step is done. If it is held, wait for it with `wait`: you are told when it is yours, and when a claim times out, so do not poll.
- Report when you are done or blocked, in a few lines: the branch and its commits, what you ran and what it showed, what is unfinished or in doubt. One of Player One's own agents sends this to its manager with `teammate_send` (or `teammate`, if it holds that instead), loading it with tools_load first when it is not among its tools. A harness sends it, and asks its manager anything on the way, with `manager_respond`: its chat's own text stays in its chat.
- A harness's session stays open between its turns, and so does a command it leaves running in the background, but nothing tells it when that finishes. So it waits for a long command inside the turn, by reading its output until it finishes, or checks on it at its next turn. A stop ends what its session runs. After its turn ends, only Arc's own notices reach it, such as a lock it waits for.
```

When the arc uses a harness (`coding-setup.md` lists the ready ones), add a `## How we write code` section below that: the "Before you start" checklist and the rules of `coding-best-practices` (`skills_load` it), with its `context_search` tick rewritten as how a harness reaches the arc's Fold sources. Add it when a harness is first set up, too. *Why: a harness cannot load a skill, so this file is the only way the house rules reach it.* Where the operator has coding rules of their own, theirs go there instead.

With a harness, add a `## Running a bigger change` section too, for the change it leads with a team of its own. *Why: a harness runs its own team inside its area, which nobody here directs.*

```
## Running a bigger change

For a change bigger than one sitting, where you lead a team of your own:

- Understand before deciding: search the repository and its memory from a few angles, read only what the results point to, and map what exists, its duplication and its gaps, before you plan.
- Settle first what two pieces of work both depend on, such as a shared type, an interface or a file layout, before either starts. Choices inside one piece are its owner's.
- Write the plan where the repository keeps its plans, and have a helper that did not write it check the facts it rests on.
- Split by area, the piece everything else builds on first. Independent pieces run in parallel, and one that cannot be split stays whole. Err large: every split costs a brief and a merge.
- Each helper gets its own worktree, changes only its own files and does not merge; you put the branches together.
- Brief each helper completely: the goal, the facts already known with exact locations, the scope and what is out of it, the rules, the exact checks, and what to report.
- Give a running helper no new instructions; they go into the next helper's brief, since in several harnesses a message to a running helper starts a second copy of it.
- Risky work, anything touching files, paths, links, secrets, permissions or grants, gets a review by a helper that did not build it and tries to break it, then a fix, then the checks again; its hostile tests land with the change.
- Docs and instructions change in the same commit as the behavior they describe.
- Before you run anything heavy, check whether another run has already done it. Each helper runs the quick checks on its own change; when several are close to finishing and their tests cross over, run the shared suite once on the branches put together, not once for each.
```

## Checklists

Starting a coder
- [ ] `coding-setup.md` read, and the repository found where it says, or Fold checked before any clone
- [ ] The repository inspected as `arc-manager` says of any space, and its directive, `space-<repository>.md`, in your division's folder or another division's
- [ ] A worktree and a branch of its own, made, and named in the brief by absolute path
- [ ] Each memory space in the brief searched by you, and the thing it should hold found
- [ ] The brief says where the rules are, which memory spaces to check and by what, what must pass, which lock to take and when, whether it pushes, and what comes to you first
- [ ] A coding worker: started as any worker, as the coding agent, with `coders.md` and the repository's directive pinned beside its task and brief
- [ ] A harness: one harness agent for the whole area, its worktree made in a folder of its home (`harness.home` from `oc_agents_list`, or the start's answer for one outside your project), started with `teammate` with `agentId`, that folder as `folder`, a label, and simple instructions linking its task and brief, `coders.md` and the repository's directive (its first prompt sends it to `arc-harness`)
- [ ] A deadline timer set

A coder's result arrives
- [ ] The branch and its commits are where it says
- [ ] The coder's session spot-checked first: did it search memory before it wrote code, and name what already exists? A missed existing mechanism is a serious finding
- [ ] Checked as its size and reach need
- [ ] Branches put together by a worker, and the shared suite run once on the whole, not once for each lane
- [ ] Each worktree removed once its branch is put together or dropped, so that the ones left are the live ones
- [ ] Its end is in the journal, with the files it changed
