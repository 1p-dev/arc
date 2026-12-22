# The Devices round: replace on approve, forget as its own verb, stale rows and operator labels

Date: 2026-09-12. Operator ruling of the same day, taking part 2 of an internal plan off the shelf. Runtime lane; the Devices page was built against the same contract by a UI lane in parallel.

## Why

Two symptoms, both on dev-host. The operator's PC and Mac each had several paired rows, all called the same thing, because identity here is possession of a private key and every reinstall mints a fresh one. And a paired record had no notion of last seen: `approvedAtMs` says when somebody said yes, which reads as ancient for a computer paired in May and used yesterday, so nothing on the page could tell a working computer from a dead row.

Commit 399177914 (part 1, 2026-09-11) had already given the store the ability to RECOGNISE a reinstall: `client.machineId` on the connect frame, `sameMachineAs` on a pending request. It deliberately stopped there, advisory only. This round decides what approval does with it.

## What landed

**Three fields on `PairedDevice`** (`runtime/src/infra/device-pairing.ts`).

- `lastConnectedAtMs`, stamped by the connect handshake after it has been decided (`markDevicePairingConnected`, called from `gateway/server/ws-connection/message-handler.ts` right after `ensureDeviceToken`). Only devices that actually got in are stamped.
- `lastDisconnectedAtMs`, stamped by the socket close (`markDevicePairingDisconnected`, from `gateway/server/ws-connection.ts`). A reconnecting computer's superseded socket closes AFTER its replacement opened, so the close handler skips the stamp when another live client still holds the same device id. Same hazard the node registry's `unregister` ownership check exists for (2026-09-07).
- `label`, the operator's own name, 1 to 64 characters after trimming and whitespace collapsing. It REPLACES `displayName` everywhere a computer is named to a person or to the agent; `displayName` keeps its meaning as the machine's own answer. `resolveShownDeviceName` in the new `runtime/src/shared/device-name.ts` is the only place that picks between them, and it lives in `shared/` so the prompt builder and the agent tool do not drag the pairing store into their import graph.

**`device.pair.list` computes three flags per paired row at request time**, never storing them: `connected`, `stale`, `nameClash`. Plus `sameMachineAsNames` on a pending request, resolved against the paired list when the listing is built, because nobody approving a request knows a device id by sight.

`connected` reads a new `context.listConnectedDeviceIds()` (`gateway/server.impl.ts`), which walks the same `clients` table `closeDeviceConnections` walks. That was deliberate: one table means a row cannot claim to be here while a removal would find no socket to cut off, which is the class of bug that made `nodes devices` call every paired computer connected in September (inbox 2026-09-06).

`stale` is `isPairedDeviceStale`: not connected now, and more than `STALE_AFTER_DAYS` (14, one exported constant) since `lastConnectedAtMs`, falling back to `createdAtMs` for a device that has never connected at all, which is the abandoned half-finished pairing. The reserved row is forced to `stale: false` at the handler: a row saying "stale" is an invitation to a sweep, and the runtime's own identity must never get one.

**`replace` on `device.pair.approve`, default true.** When the request carries a non-empty `sameMachineAs`, approving retires those rows: record deleted, tokens gone with it, any pending request of theirs cleared, companion renewal keys revoked, live socket closed with 1008, device id added to the permanent denylist. `replaced: string[]` comes back on the response and one log line names each retired device.

Revoke and not forget, and this is the one place in the codebase where that is the right way round for a row the operator did not explicitly evict: these are the same hardware's DEAD keys. The disk they were minted on is gone, nothing can ever legitimately present them again, and a browser tab still holding one would otherwise hand itself a fresh connection under the old identity. The old row's `label` carries onto the new one when the new one has none, because the name belongs to the computer rather than to the keypair the reinstall ate.

`replace: false` approves and leaves them alone, which answers the question part 1 left open (two profiles on one PC, a restored disk image) with a default rather than a rule. Nothing auto-approves on a machine id: this changes only what an operator's yes does.

The reserved identity cannot be replaced, and not because of a guard: `reconcileReservedDevicePairing` stores it with `machineId: undefined`, so `findPairedDevicesByMachineId` never matches it.

**Two thin verbs for forgetting.** `device.pair.forget {deviceId}` is `device.pair.remove` with `revoke: false` and no way to mean anything else. `device.pair.forgetStale {}` forgets every stale row and answers `{forgotten}`; it never revokes, never touches a connected computer, never touches the reserved identity. The store's `forgetStaleDevices` takes the connected set and the protected set from the caller, because the live connection table is the gateway's to read and not the store's.

Why a second verb rather than the flag: forgetting and revoking are OPPOSITE intentions, one expecting the computer back tomorrow and the other making sure it never returns, and a button wired to the wrong default of a shared verb burns a living computer's identity. `device.pair.remove` keeps its revoking default, which is what the Devices page's remove has always meant. The agent's `nodes forget` now calls `device.pair.forget` instead of remove-with-a-flag.

## The name, everywhere

`sidekickComputerName` (`infra/sidekick-node-prompt.ts`) reads the shown name, so the standing per-computer prompt line, the mode-change notice and the Devices list cannot disagree. That needed the label synchronously, and the prompt builder reads the live node registry rather than the store, so `NodeSession` gained `label`: taken at register time from the record `markDevicePairingConnected` hands back (one store call doing both jobs), and kept current by `NodeRegistry.setNodeLabel`, which `device.pair.rename` calls so a connected computer is renamed at once rather than at its next reconnect. `node.list` and `node.describe` return the pair and sort by the shown name; `nodes devices` puts the shown name in `name`; `1p devices list` shows it in the Device column and names the same-machine devices in its Flags column.

## Tests

`runtime/src/infra/device-pairing.test.ts` grew the store round: the stamps, the boundary of `isPairedDeviceStale` (exactly `STALE_AFTER_DAYS` ago is still fresh, one millisecond more is not), label validation, replace with and without the label carry-over, `replace: false`, the retired device's pending requests being cleared, `forgetStaleDevices` skipping connected and protected rows.

The one worth keeping in mind is "a forgotten device that comes back": pair, forget, then request again with the SAME keypair and get an ordinary pending request with `isRepair: false`, versus the revoked case where `isDeviceRevoked` stays true. That pair of tests is the whole reason both verbs exist, and it is asserted on the reconnect rather than on the flag.

New files: `runtime/src/shared/device-name.test.ts`, `runtime/src/gateway/server-methods/devices.list-and-labels.test.ts` (the handler's own flags, logging and side effects; the pure rules are `vi.importActual`'d rather than doubled, since doubling a rule tests the double), `runtime/src/gateway/server-methods/nodes.device-labels.test.ts`, and `runtime/src/gateway/server.device-last-seen.test.ts`, which drives a real signed device connect through `startServerWithClient` + `connectOk` and then closes the socket. The store test proves the write; only that one proves the gateway performs it.

## Gotchas for the next lane here

- `devices.reserved.test.ts` and `devices.companion-keys.test.ts` mock `infra/device-pairing.js` with an explicit factory, so ANY new import in `server-methods/devices.ts` breaks them with a missing export. Both factories are now `async` and `importActual` the pure helpers.
- The devices handler context stubs needed `listConnectedDeviceIds` and `nodeRegistry.setNodeLabel` added.
- `docs/technical/reference/rpc-methods.md` is generated by an internal plan, pinned to a commit, and was already 17 methods behind before this round. It was deliberately NOT regenerated here: doing so would sweep in several other lanes' methods. It owes `device.pair.forget`, `device.pair.forgetStale` and `device.pair.rename` at its next regeneration.
- `runtime/pnpm check` was fully green on 2026-09-12 at 14:30 UTC. The `src/knowledge/fold-runtime/retry-unindexed.ts:57` failure another lane owned had been fixed by the time this round ran.
