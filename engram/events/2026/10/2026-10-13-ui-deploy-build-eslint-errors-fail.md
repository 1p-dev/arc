> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The UI deploy build fails on an ESLint error, tests included (2026-10-13)

## What happened

1fff4face (the thread's prepend hold) added `ui/src/components/assistant-ui/thread/prepend-anchor.test.tsx`, which emulated the browser's clamp with `viewport.scrollTop = viewport.scrollTop`. Type-check and vitest were green. The remote deploy of 7ecdc84ec, the next commit, was refused by ESLint's `no-self-assign`, an error in `js.configs.recommended`. cfe276087 fixed it by writing the value back through a local (`clampToRange`: `const top = viewport.scrollTop; viewport.scrollTop = top;`).

## Why it is easy to miss

- `ui/package.json`: `"build": "npm run typecheck && eslint . && vite build"`. The host build of a remote deploy runs `npm run build` (`scripts/deploy/remote/build-on-host.sh`).
- `ui/eslint.config.js` lints every `.ts` and `.tsx` under `ui/` except `dist`: tests, `e2e/` and `dev-cards/` included. Warnings pass; errors fail.
- `tsgo`, `tsc` and vitest do not run ESLint, so a change can be green on all of them and still be refused at deploy.

## The rule

Before pushing a UI change you will deploy, run ESLint on the changed files: `cd ui && npx eslint <files>`. Recorded in `dev-skills/build/SKILL.md` (UI section) on 2026-10-13.

## Quick corrections made during the work

- Quick corrections made: `dev-skills/build/SKILL.md` gained a paragraph, "The UI build lints, and an ESLint error fails it".
- Obvious related Engram files: `dev-skills/testing-runner/SKILL.md` (says the `ui` CI lane runs ESLint), `dev-skills/remote-deploy/SKILL.md`.

## Current retrieval

- an internal note
