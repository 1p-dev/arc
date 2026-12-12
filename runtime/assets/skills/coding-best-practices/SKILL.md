---
name: coding-best-practices
description: "The house rules for writing code the next agent can read and change, in any repository: a short checklist before you start (the repository's own rules, which repository and branch you are in, its Fold or code-search source, code to reuse, how it builds and tests and where tests run, who else works there, what done means) and the craft rules (one concept per file, short functions, focused classes, split files as they grow, avoid hacks, names for the concept, comments that say why, one owner per fact, a rule that must hold everywhere in one folder behind one entry, delete superseded code, a test seen failing). Force-loaded for coding agents and coding job workers; a repository's own rules win over it, and an operator can swap it for their own per agent. Load before writing, changing, refactoring or reviewing code."
tier: deferred
tags: [coding, craft, quality, best-practices, clean-code, refactor, readability, maintainability, code-review, file-size, function-size, testing, checklist]
metadata:
  player-one:
    emoji: "📐"
disable-model-invocation: true
---

# Coding best practices

**Never work in a repository without searching its memory first. Coding or reviewing without it is the surest way to get the job wrong:** you rebuild what already exists, break a rule the code can't show you, and walk into the trap someone already wrote down. Before you read, change or review code in any repository, call `context_search` with `repos` naming every repository the job touches, and read what it finds. Search again each time you move into another repository, or into a part of one you haven't searched for. This holds whatever your brief says and however well you know the code. Where the answer says a repository has no memory space, carry on and say so in your report. Where it says a search timed out, search again before you go on; if it still fails, stop and tell whoever started you (or say so in your answer, if no one did), and go on only when they say so.

Agents who never saw your conversation will read and change this code, so write it for them. A repository's own rules come first and win where they differ from these. Your operator can replace this list with their own.

## Before you start

**Before any work, get up to speed with the repository. No exceptions, whatever your brief says.** (1) Memory first (Fold, or memory spaces): find every memory space or memory system that has indexed this repository, and any planning repository for it such as its arc repo, and search them from at least three angles: how the repository works, and what already does what you are asked. (2) Then the repository: read its AGENTS.md, CLAUDE.md and files of that kind in full, and follow them; then decide carefully what else the work needs read (READMEs, the docs your searches point to, the code with `git grep`), not everything. (3) Before you write any code or plan, tell whoever started you, in a line, what already exists for this (file and name, or none, with the searches you ran) and whether you will reuse it, extend it or build new, and why.

- [ ] Memory searched first, every space that indexes the repository and its planning repository, from three angles?
- [ ] Its AGENTS.md, CLAUDE.md and files of that kind read in full, at its root and where you work?
- [ ] Know which repository and branch you are in? If you were asked to build something sizeable outside any repository, tell whoever started you before writing much.
- [ ] Every repository the job touches searched by name (`context_search` with `repos`), and the answer read: which have a memory space, which have none, and none left timed out? If a source you were told to use errors or finds nothing it should, stop and tell whoever started you, and go on only when they say so in so many words: never code blind.
- [ ] What already exists named, in a line, to whoever started you, before any code: reuse, extend or new, and why?
- [ ] Know how it builds and tests, and where tests should run (its runners or CI, not always this machine)?
- [ ] Up to date with the remote, in your own branch or worktree, and know who else works in this area (your team, other coders), so you don't collide?
- [ ] Clear on what done means, and who reviews it?

## How to write it

Small pieces are what the next agent can read whole and change safely. The numbers are soft guidance: past one, ask whether the code still reads easily, and split when it does not.

- **Look before you write:** reuse what exists, since two versions of one thing drift apart.
- **The real world counts, unless you're asked otherwise:** plan from the real thing (a live API's answer, a real install's data, the real file), not only the code and docs, and when it's done, use it live on a test install the way a person would, within the operator's rules for live checks. Say what you looked at and used, and what you couldn't.
- **Choose the simplest thing that fully meets today's need:** every abstraction, option or indirection is one more thing to understand.
- **One concept per file,** about 200 lines; past about 300, split by responsibility (parse, decide, save, wire), not by line count.
- **One job per function,** about 40 lines, split past about 60; nest about three levels at most (return early) and take about four parameters at most (then an options object).
- **One responsibility per class or module,** about 200 lines and ten public methods, named for what it does: a `Manager`, `Helper` or `Utils` catch-all collects unrelated code.
- **Split as you grow:** when your change outgrows a file, move the new concept to a sibling module named for it, keep the old entry point calling the pieces, and change no behavior in the move. Split what your task touches, never the whole tree, which collides with everyone else's work.
- **Don't reformat what you didn't change:** leave lines you are not otherwise changing as they are (no rewrapping, renaming or tidying on the way past), since each one is more for the reviewer to read and one more conflict with the work beside yours; a real fix or refactor nearby is fine when the task needs it.
- **Avoid hacks.** Prefer the clean fix. When a quick workaround is the right call (it was asked for, or it unblocks something urgent), say so, keep it small and contained, and comment what should replace it and when. Copy-pasted near-duplicates, flags that change what a function does and unexplained magic values are hacks too.
- **Names say the concept,** in the words a stranger would search for, so the next agent finds it.
- **Comments say why** (the reason, the trap, the decision), not what the code already says, so the next agent does not undo it.
- **One owner per fact:** a shared value, limit, path or name lives in one module and is imported, so a change is made once.
- **A rule that must hold everywhere lives in one folder, behind one entry:** who may do what, a policy or a set of checks gets a folder with one public file that every caller imports, and small private parts beside it that only that folder uses. A guard test that fails when anything outside imports a private part keeps the boundary. Checks scattered across handlers drift apart, and one giant file is as hard to read as the scatter.
- **Delete superseded code** in the change that replaces it, with its tests; keep a compatibility path only while something depends on it, and say what.
- **Test what you change:** a test that pins the new rule or the fixed bug, seen failing once against the old code, since one that never failed proves nothing. Drive the real code on the path production takes: a pasted copy, hand-built facts or a helper called alone stays green when the real thing breaks.
- **A mistake that comes back gets a check, not only a rule:** a test, a lint rule or a step in the repository's checks, since a check runs every time and a rule works only when someone remembers it.
- **Attack what you build:** ask how the change could be abused, and test that too. Distrust input an agent or a user can shape (`../`, links out of a folder, huge or odd files). A check and then an action on the same path can lose to a link swapped in between. Check a permission where the data is, not only in the caller or the UI, and give every way to the same data the same one. Read what a library helper does before trusting it, since a recursive delete or copy may follow links. Work on files, paths, secrets or permissions is reviewed by someone who did not write it, trying to break it.
- **Push when you finish,** where you are allowed to, so remote agents can take part: work that is only on this machine is invisible to every agent elsewhere. Use your judgement: not before it builds and its tests pass, and never to a branch you were told not to push.
- **Claim only what you checked:** write a report or a pull request description after your last commit, name the test or the code that keeps each guarantee in it, say what you did not check, and read it again after a rebase or a merge.
