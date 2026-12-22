> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# 2026-09-20 -- batch commits, do not commit every step

Operator, mid-session, after a run of six single-purpose commits landed in about an hour: "you dont need to commit every single change each time, batch commits a little bit more please"

**The rule.** Group a coherent piece of work into one commit rather than committing each file or each step as it goes green. A commit is a unit of work somebody might revert or read later, not a save point.

**Why it came up.** The Sidekick store-publishing work went out as: the pack script, then the listing copy, then the CI workflow, then the version scheme, then the asset generator, then a size fix to the asset generator. Several of those were one task and read afterwards as churn. The size fix in particular should never have been its own commit: it was a defect in the generator committed twenty minutes earlier, found by looking at the output, and belonged in that commit.

**How to apply.** Land a whole task, then commit. Push once at the end rather than after each commit. Two things still justify a commit of their own:

- a change that must be deployed on its own, ahead of the rest (the store
  extension id had to reach dev-host before anything was published);
- work in a different repository, which cannot share a commit anyway.

Verify before the batch commit, not between every edit: the check that a generated file is the right size is part of writing the generator.

## Current retrieval

- [git concurrency and scoped commits](../../../concepts/workflows/git-concurrency-and-scoped-commits.md)
- an internal note
- an internal note
