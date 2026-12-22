---
date: 2026-09-22
topic: testing, dev box
---

> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Operator ruling: individual tests locally, batteries and whole-tree checks in CI

WSL crashed at 23:19 on 2026-09-22 about a minute after a lane started a local `pnpm run build` (runtime, `NODE_OPTIONS=--max-old-space-size=6144`), with two more lanes and an unsupervised session active. It was the second WSL crash of the round.

The operator's words: "you dont run batteries here, run individual tests, and use CI for batteries".

On the dev box, lanes run only named vitest files (e2e files one at a time), `oxlint --type-aware` and `oxfmt` on the files they touched. The runtime build, the whole-tree `pnpm lint`, `pnpm tsgo` and `pnpm check:boundaries`, and every battery run in CI: push the lane branch and dispatch `battery.yml` with `ref=<sha>` and a `lanes` filter (`runtime-lint,runtime-boundaries,tests-unit,tc-runtime` covers what those four commands prove).

## Current retrieval

- an internal note
- an internal note
