# Sign-out revokes the device: `node.unpair.self` and the nodes tool's device actions

Date: 2026-09-06. Sidekick, PLAN.md section 6 ("signing out ends it and forgets the pairing on both sides").

## What landed

**`node.unpair.self`** (`runtime/src/gateway/server-methods/nodes-unpair.ts`), a node-role gateway method taking no parameters. It removes the CALLING connection's own paired device record, tears down its node registry entry, replies, then closes the socket with 1000 / "device unpaired".

The subject is always the connection, never a deviceId in the params. That is the whole security argument: a companion cannot use it to unpair a different computer, and there is nothing to validate beyond "no parameters". It is classified in `NODE_ROLE_METHODS` (`gateway/method-scopes.ts`), so an operator connection is refused by the central role gate rather than by the handler.

Why the method exists at all: the companion holds a node-role token, and `device.pair.remove` is operator-only. Without a node-callable method, signing out in Sidekick could clear the companion's own credentials but not the instance's record, which is how test runs left several pairings named for one computer (operator finding, 2026-09-06).

**Agent device actions** (`runtime/src/agents/tools/nodes-tool.devices.ts`), reached from the `nodes` tool:

- `devices` merges `device.pair.list` with `node.list` and returns one row per paired computer: id, name, platform, connected or last seen, and the current mode when connected. `node.list` alone is not enough -- it carries neither the stored client id nor a last-seen stamp.
- `forget` removes a pairing. Disconnected: straight away. Connected: through the same `exec.approval.request` flow the `run` action uses, so the user confirms before a working computer is taken off the instance mid-session. The gate is in the tool, not in the prompt, because a tool cannot be talked out of an approval.

## The denylist decision (recommendation accepted)

`removePairedDevice` now takes `options.revoke`, defaulting to **true** so every existing caller is unchanged. Self-unpair and the agent's `forget` pass **false**.

The denylist (`devices/revoked.json`, read by `isDeviceRevoked`) is permanent by design. It exists so that a REVOKED browser, which still holds a live sidecar session and can mint fresh bootstrap tokens, cannot silently re-pair seconds after an operator removes it. That is an eviction.

A sign-out is not an eviction. The same computer signs in again the next day with the same device keypair; denylisting would refuse it and force a new deviceId, so every sign-out would leave another dead row on the Devices page -- exactly the symptom that prompted this work. Revocation stays the operator's action from the Devices page.

The observable difference, pinned in `nodes-unpair.pairing.test.ts`: after a self-unpair the old token is refused with `device-not-paired`, not with the `DEVICE_REVOKED` detail code, and `isDeviceRevoked` stays false.

`device.pair.remove` gained the same optional `revoke` flag (default true, so the Devices page is unchanged) and closes a non-revoking removal's socket with 1000 rather than 1008.

## Removed and centralised

- `clearDevicePairing` is gone. It was an unused second removal implementation that already did the non-revoking thing; `removePairedDevice(id, dir, { revoke: false })` is now the one path, which is what the parameter is for.
- `teardownNodeConnection` (`runtime/src/gateway/node-connection-teardown.ts`) holds the four things a node connection owns -- registry entry, remote skill inventory, chat subscriptions, `instance.overview` watch. The socket close handler and `node.unpair.self` both call it. Ending a node connection in two places and dropping three of the four would leave an overview watcher pushing at a nodeId nobody is listening on.

## Hooks other lanes still owe

- `runtime/src/infra/sidekick-contract.ts`: `node.unpair.self` belongs in `SIDEKICK_GATEWAY_METHODS` -- the companion calls it on sign-out, and gate 2 of `sidekick-contract.test.ts` is what proves the node role admits it.
- `runtime/src/agents/tools/nodes-tool.ts`: the two actions in `NODES_TOOL_ACTIONS` and two case labels in the switch.
- `runtime/assets/skill-data/sidekick-use/SKILL.md`: the paragraph on `nodes devices` / `nodes forget`, with the rule that the agent offers to clean up stale entries and never forgets a connected computer without being asked.
