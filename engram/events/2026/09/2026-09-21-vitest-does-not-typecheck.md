> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Vitest passing is not the typecheck passing

2026-09-21. `0ff84703a` left main's typecheck red for about half an hour and a dev-host deploy refused itself on it. The tests I added to `runtime/src/agents/tools/browser-tool.test.ts` passed under vitest, which strips types. I had run `tsc --noEmit` BEFORE writing the tests and not after.

**Rule.** After the last edit to any `runtime/` file, tests included, run `pnpm typecheck` from `runtime/` (it is `tsgo -p tsconfig.json`, which covers test files). It is what `deploy-remote.sh` runs on the host and it fails the deploy.

Also: `lock.sh run` takes its flags BEFORE the resource: `lock.sh run --for 25 deploy-dev-host "reason" -- cmd`. After the resource, `--for` is run as the command.

## And the linter is a third gate (added the same day)

Two braceless early returns of mine (`if (x) return y;`) sat on main for a day: `runtime/src/sessions/surface-presence.ts` and `runtime/src/agents/tools/browser-tool.ts`. Tests and the typecheck both pass with them; `pnpm oxlint` fails on the `curly` rule, and a peer's lanes kept tripping over it.

**Rule, complete.** After the last edit to anything under `runtime/`: `pnpm typecheck`, then `pnpm oxlint <the directories you touched>`, and read the exit code from the command itself, not from a pipe into `tail` (which reports tail's). Always brace an `if`, even a one-line early return.

## Current retrieval

- an internal note
- an internal note
