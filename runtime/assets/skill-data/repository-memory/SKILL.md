---
name: repository-memory
parent: memory-providers
description: "Saving a note to a repository space: a Fold Community project that indexes a git repository, linked as a memory space. The writer files its own note in its own checkout: finds the concept the note belongs to in the repository's engram folder, edits it or adds one with a dated event line, commits only engram paths, rebases and pushes to the branch Fold indexes. Load when save_memory names a repository's engram as the system, or when asked to remember something in a repository's memory."
tags: [memory, repository-space, repository, engram, git, save, save_memory, commit, push, checkout, harness, fold-community]
metadata:
  player-one:
    emoji: "\U0001F4DA"
    tools: [save_memory, context_search]
disable-model-invocation: true
---

# Saving to a repository space

A repository space is a git repository's own memory, its engram folder, which a Fold Community project indexes on each push and `context_search` then finds. Each writer files its own note where the next reader will look, so the space stays in order one note at a time; a scheduled pass now and then files what is left in the repository's `engram/inbox/`. `save_memory` names it as `the <owner>/<repo> repository's engram`, with the repository and the branch Fold indexes.

## Where save_memory offers it

`save_memory` offers a repository space wherever your project, a project above it or every project links it, as **Use** or as **Use and update**, since you save by pushing to the repository and never through the link. There it is listed in `save_memory({})`, and its ref as `target_slug` gives its save line. A connected memory your project links but `save_memory` cannot offer, such as one whose account waits to be picked, is refused by its ref with `write_access_denied` and the reason. One not linked to your project is answered exactly like a name that is nothing here, and so is every connected memory asked for from a sandbox. Either way nothing routes a note to it: tell whoever asked what you would have saved and where. Changing a link or an account's setting is the operator's choice, never yours. A repository's own rules for notes committed with a code change on your own branch are the repository's, not this route's.

## Who writes

A writer needs a checkout of the repository and the right to push to it. A coding harness usually has both, so it writes. An agent without a checkout does not clone one to save a note: it files the note to the repository's engram inbox through a harness connected to this instance that has a checkout (the note whole, in the harness's chat), or tells the operator what it would have saved and where. Who may push is the repository's own rule, never this instance's.

## The repository's rules come first

Read the repository's `AGENTS.md` (or `CLAUDE.md`) and its engram folder's own guide before writing: where concepts and events live, how they are named, what a note must hold and what never goes in (secrets, personal details, private hosts: a repository may be public). What they say wins. The defaults below fill only what they leave out.

## Filing the note

The goal is the current answer in one place, plus when it changed: so the next agent who searches finds the rule, not a pile of dated fragments.

1. **Find the concept the note belongs to.** Search first (`context_search` naming the space, then the folder itself). Default layout when the repository says none: `engram/concepts/<area>/<topic>.md` for what holds now, `engram/events/YYYY/MM/DD.md` for the dated record.
2. **Edit it, or add one.** Correct or extend the concept that already answers the question; add a new concept only when none does, named in the words a future search will use. Say the rule and why, not the story of how you found it.
3. **Add the dated event line**: what changed, when, and the evidence (a commit, a test, a ruling), linking the concept.
4. **A note you cannot place** goes to the engram folder's inbox (default `engram/inbox/<YYYY-MM-DD>-<slug>.md`), self-contained, for whoever keeps the repository's memory to file later.

## Committing and pushing

- **Only engram paths.** Stage and commit the files you wrote by name (`git commit -- <paths>`), never with everything else in your checkout, which may hold someone's unfinished work.
- **Never skip the hooks.** A secret-scan hook that blocks the commit found something: take it out of the note. Never `--no-verify`.
- **Rebase, then push straight to the branch Fold indexes**, so the next search finds it. Never force-push. Name the branch in full every time, as `refs/heads/<branch>`, so git can never take the name for a tag: fetch it with `git fetch origin refs/heads/<branch>`, rebase onto `FETCH_HEAD`, and push with `git push origin HEAD:refs/heads/<branch>`. If your checkout is on another branch, do not switch it: file the note in a separate worktree of that branch (`git fetch origin refs/heads/<branch>`, then `git worktree add --detach <dir> FETCH_HEAD`, push as above, then remove the worktree), unless the repository's rules say otherwise.
- **A branch is a branch name.** If the branch you were given is `HEAD` or starts with `refs/`, push nothing and tell the operator: pushing to a name like `refs/tags/v1` makes a tag on the remote, and in many repositories a tag is a release.
- **A push that fails is said plainly**: to whoever asked, with the error and what is left (committed here, not pushed). Rebase once more after a rejected push; past that, stop and say so rather than retrying or forcing.

The note is searchable once Fold Community has indexed the push, usually within minutes.

After the repository is renamed or moved on GitHub, update its Fold project's owner/repo, then `memory_accounts action=connect` with the same account and space and nothing else: only a connect refreshes the owner/repo that `context_search` `repos` matches; listing the spaces does not.

## Checklist

- [ ] The repository's own memory rules read, and followed where they speak
- [ ] The note edits or adds a concept, with a dated event line, or sits in the inbox
- [ ] Nothing in it the repository should not hold
- [ ] Only engram paths committed, hooks run, no force-push
- [ ] Pushed to `refs/heads/<the indexed branch>`, or the failure said plainly
