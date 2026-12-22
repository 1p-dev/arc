# npx oxfmt in a worktree with no node_modules is not the locked version

**Date:** 2026-11-13. Found landing the compaction stack from an agent worktree.

## What was seen

- check-landing's boundaries step failed at `format:check` on a runner. Locally, `npx oxfmt --check` from `runtime/` reported 65 files across the tree, including three of mine.
- The worktree had no `runtime/node_modules`. npx therefore downloaded the latest oxfmt (0.78.0), while `runtime/pnpm-lock.yaml` pins 0.41.0. The two versions wrap a leading comment before an expression differently (`/* secret-scan-ok */` before a long right-hand side), so 0.78 flags code that 0.41 formatted.
- With `npx -y oxfmt@0.41.0 --check`, my files were clean, and the tree had one real failure: `runtime/src/context-sources/store.ts`, which has been unformatted on main since 2bdd765119.

## Rule

- In a worktree with no installed `node_modules`, run the pinned version: `npx -y oxfmt@0.41.0 ...` from `runtime/` (read the pin from `runtime/pnpm-lock.yaml` if it moves). Never format with a bare `npx oxfmt` there: it rewrites files to another version's style and the runner then flags them.
- check-landing reads the whole runtime tree for `format:check`, so a failure there can come from main itself. Name the file with a pinned `--check` before touching anything.
