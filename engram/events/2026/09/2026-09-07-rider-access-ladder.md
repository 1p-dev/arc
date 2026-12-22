# Sidekick: four access choices, and the contract keyed by tool

Date: 2026-09-07. Gateway side of the operator ruling recorded in an internal plan. The companion side lands in parallel in the Sidekick companion (which pins the same lists).

## The ruling

The five-mode picker becomes four: **Off**, **Observe only**, **Change things**, **Full access (YOLO)**. There is no Advanced access mode any more. Every choice except Off and Full access shows its options underneath, and the ticks belong to the mode they appear under, so a mode no longer says what it admits by its name alone. Element snapshot and `ui.verify` move from the acting set to the seeing set: they read the accessibility tree and change nothing, so Observe only admits them.

Wire spellings did not move: `off`, `observe`, `control` (Change things) and `full-access`. Only the labels changed.

## What changed on the gateway

- `runtime/src/infra/sidekick-contract.ts` is now keyed **by tool**, not by mode. `SIDEKICK_VERBS_BY_TOOL` (screen, act, shell, files), `SIDEKICK_LOWEST_MODE_BY_TOOL`, `SIDEKICK_VERBS_NEEDING_CONTROL` (`fs.write` alone), and the derived `SIDEKICK_TOOLS_BY_MODE` and `sidekickLowestModeForVerb()`. `SIDEKICK_VERBS` is unchanged in content. `SIDEKICK_VERB_MODE_WIRE` is gone with the mode keys it spelled.
- `SIDEKICK_LEGACY_MODE_ALIASES = { advanced: "control" }`: a companion installed before the change still sends `sidekick.mode:advanced`, and `parseSidekickMode` reads it as `control` with whatever `sidekick.tool:` caps it carries. Delete the alias once the installed app is past this change.
- Labels in `sidekick-mode.ts`: Off, Observe only, Change things, Full access. Tool labels unchanged (See the screen, Act on the screen, Run commands, Files).
- The standing line reads the ticks for Observe only and Change things both, and neither for Off or Full access, which have no options. Full access no longer lists granted folders: everything the account can reach is open, so naming them would read as a limit that is not there.
- **A shell is no longer Full access only.** `sidekickCapsAdmitShell()` admits Full access, or Change things with Run commands ticked; `exec host=node` node selection and the pre-dispatch refusal both read it. The refusal is now `Sidekick on <computer> is in <mode>; shell commands need Run commands ticked or Full access` -- both remedies, because sending somebody already in Change things to Full access is a switch they do not need to touch.
- The three `*_MODE_NEEDED` maps in `nodes-screen-capture.ts`, `nodes-control.ts` and `nodes-files.ts` are derived from the contract through `sidekickModeNeededFor()`, so a verb that moves between the seeing and acting sets takes its refusal wording with it. Files reads now say "needs Observe only or higher"; only `fs.write` says "needs Change things".

## Traps found while doing it

- `ui.snapshot` and `ui.verify` still live in `nodes-control.ts` (they share the element table), but they belong to the `screen` tool. Module ownership is not tool membership, and the compile-time verb guards (`screenVerb`, `actVerb`) are what keep the two from drifting.
- `NODE_OBSERVE_COMMANDS` now means the whole See the screen set (five verbs), not three. It is only read by the command-policy tests, and every Sidekick verb is allowlisted on a desktop anyway, so the widening is inert at the gate.
- A companion in `observe` or `control` that reports NO ticks renders the bare label and no folders. Nothing ticked and nothing said are different answers and only the computer's own refusal can tell them apart, so the line does not invent a set.

## Skills

`sidekick-use`, `sidekick-setup` and `desktop-router` carry the four names, what each admits, the tick vocabulary and the refusal table. `sidekick-setup` no longer says "Today the useful pair is Off and Full access; Observe and Control are being built" -- all four choices exist. Operator ruling in the same message: do not add "check the connection status first" advice to these skills, it wastes turns.

## Still open

- `desktop-router` keeps its existing "no standing line at all -> call `oc_nodes devices` first" branch. That predates the ruling and answers a different question (is anything paired at all), so it was left alone rather than removed under a ruling about pre-checks.
- The tray no longer carries the mode radios (PLAN section 6: it keeps Pause all access and shows the active connection's access as text). The gateway has nothing that renders the tray, so nothing here changed for it; skill prose now says "connection page" rather than "tray switch".

## Found at the 0.3.205 tag: two suites pin the standing line and the devices shape from outside the Sidekick files

`runtime/src/agents/tools/nodes-tool.devices.test.ts` pins the per-device shape the `devices` action returns, and `platform-tests/unit/prompt-builder-bytes.test.ts` pins the exact text of the Sidekick standing line under "the Sidekick standing line". Neither imports from the rider files, so a lane that changes `sidekick-node-prompt.ts` or `nodes-tool.devices.ts` and runs "the tests for every touched file" does not run them, and the ladder lane's thirteen-file list missed both. The battery caught them at the tag. Rule for any Sidekick lane touching the standing line or the devices action: run those two suites as well, and name them in the gate list sent to the coordinator.
