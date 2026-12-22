# One contract for the five gates a Sidekick verb passes

Date: 2026-09-06

## The problem

Five gates decide whether a verb the Sidekick companion serves ever reaches the user's computer, and each is maintained on its own:

1. the connect schema (`runtime/src/gateway/protocol/schema/frames.ts`, compiled as `validateConnectParams`)
2. the node role's method allowlist (`runtime/src/gateway/method-scopes.ts`, `role-policy.ts`)
3. the per-platform node command allowlist (`runtime/src/gateway/node-command-policy.ts`)
4. exec host routing (`runtime/src/agents/bash-tools.exec-host-routing.ts`)
5. the Vault node guard (`runtime/src/agents/bash-tools.exec-node-shell-vault.ts`)

Four of them were hit one at a time during the Sidekick build-out, and on 2026-09-06 an agent hit the fifth as `node command not allowed: "screen.record" is not in the allowlist for platform "win32"`. A verb present in four gates and missing from the fifth does not read as a missing allowlist entry: it reads as a broken companion, in the other repository.

## What landed

`runtime/src/infra/sidekick-contract.ts` is the one source of truth: the verbs each access mode admits (`observe`, `control` empty with the planned input verbs named, `fullAccess`), the whole advertised set, the caps (`vault.substitute` and the `sidekick.mode:` prefix), the mode vocabulary, the client id, mode and role a companion declares, the gateway methods it calls, and the desktop platforms with the connect-frame spelling of each (`win32`, `darwin`, `linux`).

The repeats now consume it. `node-commands.ts` reads `NODE_SHELL_COMMANDS` and `NODE_OBSERVE_COMMANDS` from the contract. `node-command-policy.ts` spreads `SIDEKICK_VERBS` into its host exec set and builds every desktop platform's defaults from `SIDEKICK_DESKTOP_PLATFORMS`, so `PLATFORM_DEFAULTS` is typed `Record<PlatformId, string[]>` and a missing desktop is a type error rather than a refusal on a customer's machine. `sidekick-mode.ts` re-exports the mode list and cap prefix from the contract instead of restating them, and `VAULT_SUBSTITUTE_CAP` is the contract's constant.

`runtime/src/gateway/sidekick-contract.test.ts` (gateway vitest config) holds all five gates against it, on every desktop platform, and every assertion names the gate it guards so a failure says which one to fix. It checks the connect frame the Sidekick companion builds validates; that `instance.overview` is dual-role and `agents.list` stays refused for a node; that every verb is allowlisted on each desktop and on no phone or unplaceable node, and is still refused when the node did not declare it; that an explicit `host: "node"` routes to the computer under the default policy whatever `tools.exec.host` is; and that the Vault guard admits a node declaring `vault.substitute` and refuses one without.

One small change to make gate 4 testable at its default: `SIDEKICK_DEFAULT_NODE_HOST_POLICY` lives in the contract and is used by the one `??` in `bash-tools.exec.ts`, so the test asserts the default rather than a value someone handed it. It sits in the contract rather than in `bash-tools.exec-host-routing.ts` deliberately: that file was being rewritten upstream the same day, and the default is part of the Sidekick agreement rather than of the routing logic.

## The companion side

The Sidekick companion holds a matching copy of the same lists and pins them against its own mode and gateway constants, with a note naming `runtime/src/infra/sidekick-contract.ts` and the rule that both change together. Its methods check scans the companion's own call sites rather than maintaining a hand-written list, so drift fails immediately.

## Worth knowing

- The companion advertises every verb in its connect frame whatever mode it is in, because `commands` cannot change while a connection is open. The gateway allowlist only says a desktop platform may be sent a verb; the companion's local `ModeGate` is the boundary that refuses.
- `screen.record` is deliberately not a contract verb. It stays a dangerous command that reaches a computer only through `gateway.nodes.allowCommands`, so the refusal the operator saw was the gate working.
- The mode rides in `caps` (`sidekick.mode:full-access`) because the connect schema is `additionalProperties: false` and admits no field of its own. The test pins that: a frame carrying an invented `sidekickMode` field is refused.
- Still open, reported rather than fixed: the agent-facing `nodes` tool offers a `screen_record` action (`runtime/src/agents/tools/nodes-tool.ts`) that invokes `screen.record`. That verb is in `DEFAULT_DANGEROUS_NODE_COMMANDS` and in no platform's defaults, so the action is refused on every platform, phones included, until an operator adds it to `gateway.nodes.allowCommands`. An action that is default-denied everywhere is what made the refusal read as a Sidekick bug. The fix is a product call: gate the action on what the node declares, or make the refusal name `gateway.nodes.allowCommands`.
- A sixth copy of the Observe verb names landed the same day in `runtime/src/agents/tools/nodes-screen-capture.ts` (`SCREEN_CAPTURE_COMMAND`, `SCREEN_DISPLAYS_COMMAND`, `WINDOWS_LIST_COMMAND`). It should read `SIDEKICK_VERBS_BY_MODE.observe` from the contract.
