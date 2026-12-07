---
name: arc-coding
description: "Experimental: arcs are not in production use yet. The coding pack for an arc: what a lead, a worker and setup add on top of their role skills when the work is code. Repositories and their memory, worktrees and branches, checks, reviews and merges. Load beside arc-lead, arc-worker or arc-setup when a division writes code."
tier: deferred
tags: [arc, coding, code, repository, worktree, branch, pull-request, review, checks, harness, pack]
---

# Coding in an arc

> **Experimental: arcs are not in production use yet.**

## Time comes first
People wait on everything you do, so treat their time as precious. These are guidelines, not rules: use your judgement and keep it simple.
- Before a slow step (a full test run, a build, a deploy, a review), batch what will need it soon and run it once.
- Run steps that don't depend on each other side by side, not one after another.
- When a slow step fails, fix the causes you can already see before running it again, rather than one fix per run.
- Ask: if ten of these were waiting, would I do them one by one?
- Give times as the clock time a person will wait, and say so at once when one slips.
- If batching or waiting would cost more than it saves, don't.

This adds what code needs to the role skills; it changes none of them. A coding worker is usually a harness (such as Claude Code or Codex), kept long on one area of a repository. `coding-best-practices` is how any coder works; this is only what an arc adds.

## For the lead

- **A repository's memory space is always on the worker's memory list,** with the arc-repo's, wherever one exists. A repository is usually indexed by itself, so its code needs no saving; its space holds what the code doesn't say.
- **One branch per round for each repository it touches, named after the round, and that branch is its pull request,** so a round ships, is reviewed and is rolled back as one piece. Check the round as a whole before it is merged; then its branches are deleted.
- **One long-lived worker per area of a repository** (a package, a service, a feature). Send each job back to the worker that holds that area.
- **Shared things get one owner at a time:** a test runner, a deploy target, a branch. Say in the operator's rules which lock each needs.
- **Bringing finished work together is a worker's job, never yours:** updating branches, running the shared checks, merging and deploying would fill the context you keep for intent. Where several coders share a repository, one division does it for the whole arc (usually called Ops), unless the operator's rules say otherwise: it keeps the queue for the shared runners, checks the waiting changes together in one run, merges what passes and deploys it. You hand over what is ready, with its evidence.
- **What only the operator decides about code is in their rules:** who merges, what deploys need their word, how reviews are done. Where those rules leave it open, try to have a review done by a model from a different family than the one that wrote the code, at about the same level: another family tends to miss different things, and a much weaker model finds little.

Checking a coder's check-in, beside the lead's own list
- [ ] Its memory search, and what already existed, named before it coded (open its session and look on a bigger job)
- [ ] The branch and its commits, the checks run and what they showed
- [ ] The real thing looked at in planning and used live when done, or why not (`coding-best-practices`)
- [ ] Docs and anything else that describes the changed code brought in line
- [ ] Nothing left behind: worktrees, old branches, processes

## For the worker

- **Get up to speed first,** as `coding-best-practices` says: memory first, then the repository's own instruction files (AGENTS.md, CLAUDE.md and their kind) in full, then only what the job needs.
- **A plan for code** adds `arc-coding-plan` to `arc-plan`.
- **Search memory the whole way through, not only at the start.** Whenever you move to another part of the code, or need anything from a repository (where something lives, how it works, what calls it, why it is so), search its memory first and rely on it: that is what the index is for. If you find yourself grepping or reading around for code, take that as the cue to search memory, then use grep to confirm what it found.
- **Start from up to date:** fetch and pull the repository, and start or rebase your branch on the latest of its base, before any work and again before you push.
- **Your worktree is your own,** and you keep it from job to job. Work on your round's branch; where others share the round in the same repository, work on a short branch off it and merge into it when done. Change files only in your worktree. A push, a shared branch, an install or anything outside it only where your job or the operator's rules say so.
- **A repo without its ready note:** stop and tell your lead.
- **The repository's rules win** over yours where they differ, except where the operator's rules say otherwise.
- **Check your work the way the repository says,** on the machines the operator's rules name, and attack it: how could it break or be abused? A check that passed on a version is not run again on that version, by you or by anyone you hand it to: every run takes a shared runner from someone else. After you bring your branch up to date, re-run only what the update could have changed.
- **Can it be solved here?** Some problems can't be fixed at the layer you're in: security from reading free text, catching every spelling of something, guaranteeing what a model says. Don't build around them: say why in one line, recommend the approach and where it belongs, put it in the plan, and let your lead choose. If a change is about to go to review a fourth time, flag it to your lead.
- **Commit as you go,** with the item in each message, and push when your work should be seen or kept. No secret in a file, a commit or a message.
- **Leave no mess.** When a round is merged or dropped, delete its branches (local and remote); when you finish, remove your worktree. Stop any process you started and delete scratch files. Nothing of yours is left lying around for someone else to wonder about.

Checking in, beside the worker's own list
- [ ] Your branch on the latest base before you pushed
- [ ] Branch, commits and checks named, with what they showed
- [ ] The real thing looked at when you planned and used live when done, or why not (`coding-best-practices`)
- [ ] Docs, tests and callers of what you changed brought in line
- [ ] Pushed where it should be; finished worktrees, branches, processes and scratch cleaned up

## For setup

- [ ] Each repository ready before any coding division starts: `arc-coding-setup`
- [ ] An arc with a lot of coding: an Ops division with its lead, which owns the shared runners and their queue, the combined check, merging and deploys, and keeps the machines healthy and clear of leftover worktrees
- [ ] Each repository the arc works in found or cloned once, in one place the operator's rules name
- [ ] Each indexed for search, and its memory space on the memory list of every division that works in it
- [ ] The operator's rules for coders: where worktrees go, which machines run checks, who reviews and merges, what deploys need
