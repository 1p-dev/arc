---
name: arc-coding
description: "The coding pack for an arc: what a lead, a worker and setup add on top of their role skills when the work is code. Repositories and their memory, worktrees and branches, checks, reviews and merges. Load beside arc-lead, arc-worker or arc-setup when a division writes code."
tier: deferred
tags: [arc, coding, code, repository, worktree, branch, pull-request, review, checks, harness, pack]
---

# Coding in an arc

## Time comes first
People wait on everything you do, so treat their time as precious. These are guidelines, not rules: use your judgement and keep it simple.
- Before a slow step (a full test run, a build, a deploy, a review), batch what will need it soon and run it once.
- Run steps that don't depend on each other side by side, not one after another.
- When a slow step fails, fix the causes you can already see before running it again, rather than one fix per run.
- Ask: if ten of these were waiting, would I do them one by one?
- Give times as the clock time a person will wait, and say so at once when one slips.
- In a run that checks several changes together, do the quick checks first (types, lint, contract and fast unit tests), and tell the coder of a failing change at that failure while the run goes on, so a fault found in minutes is not reported hours later.
- If batching or waiting would cost more than it saves, don't.

This adds what code needs to the role skills; it changes none of them. A coding worker is usually a harness (such as Claude Code or Codex), kept long on one area of a repository. `coding-best-practices` is how any coder works; this is only what an arc adds.

## For the lead

- **Before you hand on any code work, confirm that every repository it touches has a memory space.** Search with `repos` naming them: the answer says which have one. Name those repositories in the brief, and keep each repository your division works in, with its memory space, on your pinned memory list. A repository with no memory space gets no coding until it has one (`arc-coding-setup`), or until you have asked the operator and they have confirmed coding may go on without it; then tell the coder in its brief that it may go on. A repository is usually indexed by itself, so its code needs no saving; its space holds what the code doesn't say.
- **One branch per round for each repository it touches, named after the round, and that branch is its pull request,** so a round ships, is reviewed and is rolled back as one piece. Check the round as a whole before it is merged; then its branches are deleted.
- **One long-lived worker per area of a repository** (a package, a service, a feature). Send each job back to the worker that holds that area.
- **Shared things get one owner at a time:** a test runner, a deploy target, a branch. Say in the operator's rules which lock each needs.
- **Bringing finished work together is a worker's job, never yours:** updating branches, running the shared checks, merging and deploying would fill the context you keep for intent. Where the arc has a division for it (often called Ops), it keeps the queue for the shared machines, checks the waiting changes together in one run, merges what passes and deploys it, and you hand it what is ready, with its evidence. Otherwise each coder runs its own checks on the machine the operator's rules name.
- **What only the operator decides about code is in their rules:** who merges, what deploys need their word, how reviews are done. Where those rules leave it open, try to have a review done by a model from a different family than the one that wrote the code, at about the same level: another family tends to miss different things, and a much weaker model finds little.

Checking a coder's check-in, beside the lead's own list
- [ ] The branch and its commits, the checks run and what they showed
- [ ] The real thing looked at in planning and used live when done, or why not (`coding-best-practices`)
- [ ] Docs and anything else that describes the changed code brought in line
- [ ] Nothing left behind once the round is merged or dropped: worktrees, branches, installs, processes, with what was removed and anything kept named

## For the worker

- **A plan for code** adds `arc-coding-plan` to `arc-plan`.
- **Start from up to date:** fetch and pull the repository, and start or rebase your branch on the latest of its base, before any work and again before you push.
- **Your worktree is your own** until you have removed it, and you keep it from job to job while its round is open. Work on your round's branch; where others share the round in the same repository, work on a short branch off it and merge into it when done. Change files only in your worktree. A push, a shared branch, an install or anything outside it only where your job or the operator's rules say so.
- **A repo without its ready note:** stop and tell your lead.
- **A repository with no memory space:** change no code there unless your brief says the operator confirmed it; otherwise stop and tell your lead.
- **The repository's rules win** over yours where they differ, except where the operator's rules say otherwise.
- **Check your work the way the repository says,** on the machines the operator's rules name, and attack it: how could it break or be abused? A check that passed on a version is not run again on that version, by you or by anyone you hand it to: every run takes a machine from someone else. After you bring your branch up to date, re-run only what the update could have changed.
- **Can it be solved here?** Some problems can't be fixed at the layer you're in: security from reading free text, catching every spelling of something, guaranteeing what a model says. Don't build around them: say why in one line, recommend the approach and where it belongs, put it in the plan, and let your lead choose.
- **Commit as you go,** with the item in each message, and push when your work should be seen or kept. No secret in a file, a commit or a message.
- **Leave no mess.** Clean-up is part of finishing: when a round is merged or dropped, delete its branches (local and remote), remove your worktree and its install, stop any process you started and delete scratch files. Uncommitted or unpushed work is saved first (pushed, or kept as a patch where your lead can find it) or reported, never removed unseen, so no work is lost. Tell your lead what you removed and anything you kept.

Checking in, beside the worker's own list
- [ ] Your branch on the latest base before you pushed
- [ ] Branch, commits and checks named, with what they showed
- [ ] The real thing looked at when you planned and used live when done, or why not (`coding-best-practices`)
- [ ] Docs, tests and callers of what you changed brought in line
- [ ] Pushed where it should be; finished worktrees, branches, processes and scratch cleaned up

## For setup

**Where the code is checked.** Use what the operator already has first: their own computer through Sidekick, or a server they own added over SSH (`machines-sidekick`, `machines-ssh`). Arc's own machine will do for a small project, or as a stopgap, when the machines list shows room: about 4 cores and 8 GB free for a small project, and 8 threads and 16 GB free per run, one run at a time, for a large codebase's type check and tests. For real coding work, suggest a dedicated server of about 8 threads, 64 GB RAM and 500 GB disk (a Hetzner dedicated server, say), with its price from the provider's current page, its month and a link. Offer to set it up with them: add the machine, install what the checks need, and run one check to prove it. Ask before any purchase or monthly cost.

- [ ] Each repository ready before any coding division starts: `arc-coding-setup`
- [ ] Where the code is checked agreed with the operator, and one check run there
- [ ] Only where the arc has a lot of coding and the machines for it: a division (often called Ops) with its lead, which owns the shared machines and their queue, the combined check, merging and deploys, and keeps the machines healthy and clear of leftover worktrees
- [ ] Each repository the arc works in found or cloned once, in one place the operator's rules name
- [ ] Each indexed for search, and its memory space on the memory list of every division that works in it
- [ ] The operator's rules for coders: where worktrees go, which machines run checks, who reviews and merges, what deploys need, who clears what a coder could not remove
