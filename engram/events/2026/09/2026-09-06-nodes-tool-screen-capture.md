# nodes tool: seeing a Sidekick computer's screen

Date: 2026-09-06. Lane: nodes-tool screen capture (Sidekick Observe verbs).

## What landed

Three `nodes` actions for the Observe half of a Sidekick companion, plus the helper module they live in.

- `runtime/src/agents/tools/nodes-screen-capture.ts` -- new. Payload parsing, compact views, temp path and write, the refusal wording, default-computer selection and window resolution. Pure logic apart from the two file calls, so it is testable without a gateway.
- `runtime/src/agents/tools/nodes-tool.ts` -- the actions `screen_capture`, `displays` and `windows`, the `devices`/`forget` hooks into the unpair lane's `nodes-tool.devices.ts`, and a declared-commands pre-check now shared with `screen_record`.
- `runtime/assets/skill-data/sidekick-use/SKILL.md` -- "Seeing the screen" and "The paired computers"; the refusal table gained the screenshot rows.

Actions and params: `screen_capture { node?, display?, window?, maxWidth? }`, `displays { node?, verbose? }`, `windows { node?, verbose? }`.

## Decisions worth keeping

**The base64 never enters the transcript.** A capture is written to the managed temp dir and reported as `MEDIA:<path>`, with the image block added only when the model has vision, through `sanitizeToolResultImages` -- the same contract `camera_snap` and `photos_latest` already hold. The text line lands whatever the model is, because a model with no vision otherwise gets an empty result and no idea where the picture went.

**A raw `invoke` of `screen.capture` is RUN down the media path, not blocked.** The other four entries in `MEDIA_INVOKE_ACTIONS` refuse and name the dedicated action; `screen.capture` is the exception because reaching for the raw verb is reasonable and costing the model a turn buys nothing, and because the block is bypassable by `allowMediaInvokeCommands` while the routing is not. Either way the PNG lands on disk.

**One copy of the verb names.** `SIDEKICK_VERBS_BY_MODE.observe` in `runtime/src/infra/sidekick-contract.ts` owns them. The contract exports a positional tuple rather than named constants, so `nodes-screen-capture.ts` pins each name through `observeVerb<T extends ObserveVerb>()`, which makes a rename in the contract a compile error here, and a test asserts the three constants are exactly that list. Named per-verb exports on the contract would remove even that.

**Refusals are mapped, not paraphrased or collapsed.** Each `SIDEKICK_*` code has a different next move, and "screen capture failed" is how an agent ends up retrying something that will never work.

- `SIDEKICK_MODE_REFUSED` -> `the user's Sidekick is in <mode>; this needs <Observe|Control> or higher; ask the user to raise it, do not retry`. The mode comes from the node's own `sidekick.mode:*` capability (`readSidekickModeFromCaps`), so the sentence names the switch position the owner is actually on. The needed mode is per verb: Observe for the three Observe verbs, Control for `screen.record`.
- `SIDEKICK_TARGET_NOT_FOUND` -> list again and pick from what comes back.
- `SIDEKICK_DRIVER_UNAVAILABLE` -> the macOS Screen Recording grant, then a restart; do not retry until they say they have.
- `SIDEKICK_CAPTURE_FAILED` -> one retry, then tell the user.

A refusal reaches the tool two ways -- inside the payload, the way `shell.run` reports one, or as a thrown gateway error carrying the code in its message -- and both are mapped to the same words.

**Not offering a verb is a different answer from refusing it.** A node that declared commands and does not carry the verb gets `this computer does not offer <screen capture|screen recording>; it may be an older Sidekick or a headless node`, returned as a plain text result rather than thrown: nothing failed, and no mode change helps. A node that declared NOTHING (the `node.pair.list` fallback in `nodes-utils.ts` carries no command list) is not judged: silence is not a denial, so the call goes out and the computer's own refusal is the honest answer. Operator ruling the same day: on Sidekick computers all node tools are enabled at the gateway and the companion's mode is the only gate, so there is deliberately NO allowlist pre-check in the tool.

**Two computers are never guessed between.** With no `node`, the tool picks the single connected computer declaring the verb; with two it refuses and names them, the way `exec host=node` does. A screenshot of the wrong person's desktop cannot be taken back.

**A window is found by title as well as by id.** `window: "invoices"` calls `windows.list` first and matches the title case-insensitively; two matches come back as both candidates, never a guess.

## Verification

`pnpm tsgo`, `npx oxlint --type-aware` and `npx oxfmt` clean on the four touched files. 79 tests over `nodes-tool.test.ts`, `nodes-screen-capture.test.ts`, `nodes-tool.devices.test.ts`, `plugin-graph-budget.test.ts` and `node-command-policy.observe.test.ts`; 30 more over the skills index suites after rebuilding `runtime/assets/skills-index.json`.

The wire contract for `screen.capture` (`format/base64/width/height/scale/target/capturedAtMs/downscaledFrom`) is not written down in an internal plan -- it reached this lane through the coordinator only. `downscaledFrom` is parsed as `{width, height}` and dropped when malformed rather than guessed. Worth adding to the planning docs beside the `shell.run` wire contract in `FULL-ACCESS.md`.
