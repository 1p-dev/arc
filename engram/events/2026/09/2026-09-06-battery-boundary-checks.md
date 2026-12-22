# The other twenty-seven checks nothing was running

Date: 2026-09-06. Lane battery-boundary-checks, following fix-lint-type-aware.

`runtime`'s `pnpm check` is twenty-nine steps. The lint lane closed the ninth.
The other twenty-seven ran in no battery lane and in no workflow: five
generator and pin checks, the formatter, the plugin-sdk export sync, and twenty
bespoke boundary guards -- the extension/core import boundary, the plugin-sdk
subpath rules, the centralised path comparison, the wire header names, the
pairing account scope, the webhook body order. Every one of them was written
down after an incident, and every one of them ran only when a person typed
`pnpm check`.

**Three of the twenty-seven were red on `main`** when this lane measured them at
aa81b4bbc. Nobody had typed it in a while.

## The three, and what each says

**`check:pi-patch-pins` had been dead for three days.** The 2026-09-03
`[object Object]` sweep added `import { textFromUnknown } from
"../src/shared/unknown-text.js"` to `scripts/check-pi-patch-pins.mjs`. There is
no `unknown-text.js` on disk -- the module is TypeScript -- and a plain `.mjs`
run by plain node cannot resolve it, so the check died with
`ERR_MODULE_NOT_FOUND` before executing a line. It is the script that proves the
pi-ai and pi-coding-agent patches still apply and that pnpm and npm deliver them
identically; three days of installs went unverified.

The instructive half: `src/agents/check-pi-patch-pins.test.ts` imports that
script and was green throughout, because **vitest's resolver maps `.js` onto
`.ts` and node's does not**. A green suite over a script that cannot start. Any
tool with a friendlier resolver than the one production uses can hide this; the
generalisation is the same one the migration skill states about tsgo versus the
preview binary -- two resolvers in one tree, one of them wrong, and the wrong
one answering cleanly.

The guard added is the general form: for every `.mjs` in `scripts/` that names a
module existing only as TypeScript, every package script that runs it must load
tsx (`scripts/build-skills-index.mjs` was already the right shape). It carries
its own control -- the set of such scripts is asserted non-empty and by name, so
a rename cannot leave the rule passing over nothing.

**`lint:plugins:no-extension-test-core-imports`** had two feishu suites
importing `withEnvAsync` from `src/test-utils/env.js` instead of the bridge at
`test/helpers/extensions/env.ts` that re-exports the same binding, and that four
other extensions already use. Red since the runtime rename on 2026-09-02.

**`lint:paths:comparison-centralised`** had a hand-rolled containment test two
days old in `src/workspaces/tools/shared.ts`: the Flowdown plan lock deciding
whether a write or delete touches the compiler's bound `plan.md` with
`resolved === planPath` plus a `startsWith`. Its two sides are independently
resolved routes to one directory -- the job's own workspace row, and the ref the
caller was handed -- and two routes to one directory routinely differ in
spelling, which is deploy 93 exactly. Here the failure is quieter and worse than
a boot that stops: the lock does not fire and the compiler's plan is edited
underneath it. The guard exists precisely to stop that class growing back, and
it had been shouting into an empty room for two days.

## The lane

One lane, `runtime-boundaries`, `no-counts`, 20 minute job timeout, scale 1
(named before the `runtime-*` glob for the reason `runtime-lint` is: a lane that
runs no tests has no reader for a per-test timeout). `runtime=1`,
`runtime_build=0` -- measured by running the whole chain green in a worktree
with no `dist` at all, not assumed.

Two decisions worth keeping:

- **The list is derived, never restated.** `scripts/run-check-boundaries.mjs`
  reads `package.json`'s own `check` chain and drops exactly the two steps whose
  own lanes run them (`typecheck` -> tc-runtime, `lint` -> runtime-lint), each
  named with its owner. A copied list would drift, and the drift would be this
  same hole wearing a different hat: a guard added to `check` next month would
  simply not be in the battery. A step it cannot read as `pnpm <script>` refuses,
  the way `battery-plan.sh` refuses an unknown lane. The pin that the owned set
  is exactly `{lint, typecheck}` is paired with a pin that both owner lanes are
  still in the table -- a skip is only safe while its owner exists.
- **It does not stop at the first red**, unlike `check` itself. One CI job whose
  exit code is its whole verdict; stopping at step three would hide what
  twenty-four and twenty-six had to say. It runs all of them, prints each with
  its duration, and lists every failure with the command to reproduce it.

Cost: 82 s on the dev box for all twenty-seven; the slowest single step is
`format:check` at 12.5 s, then `plugin-sdk-subpaths-exported` at 12.3 s.

## Still outside

`lint:ui:no-raw-window-open` is green and is a `lint:*` script that `check` does
not run -- it guards `ui/` from the runtime package. `lint:docs` is green and is
`pnpm dlx markdownlint-cli2`, which downloads 86 packages to lint one file
(README.md). Neither joined the lane: a battery lane must not fetch a toolchain
at run time, and neither is in the aggregate the lane mirrors. Both are named
here so their absence stays a decision rather than an oversight.
