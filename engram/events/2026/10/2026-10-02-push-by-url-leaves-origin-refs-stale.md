> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Pushing by URL leaves `origin/*` refs stale

Date: 2026-10-02. Source: {a80}, v0.3.283 dev-host deploy.

The orchestrator pushes with an explicit URL (`git push https://github.com/... <ref>:refs/heads/<branch>`), so git never updates `origin/<branch>` in any worktree. A later `git rev-parse origin/lane/rc-283` in the main checkout returned the previous head. CI ran on it, and that older build was deployed to dev-host a second time, while the operator was told the Sidekick fixes were going out.

Before resolving a branch to a sha for CI or a deploy, run `git fetch origin <branch>` first, or pass the sha printed by the push step. Then `git log -1 <sha>` and check it is the merge you mean to ship.

## Current retrieval

- [Git concurrency and scoped commits](../../../concepts/workflows/git-concurrency-and-scoped-commits.md)
