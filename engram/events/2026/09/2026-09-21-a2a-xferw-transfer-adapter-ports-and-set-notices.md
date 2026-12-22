> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A file transfer: the adapter's ports and the per-set chat notices, and what two lanes learned building them

Lanes `{xferw2}` and `{xferw3}`, 2026-09-21, wiring agent sharing onto the instance transfer component (`runtime/src/instance-transfer/`, built externally and never edited by either lane; component changes go through an internal plan). This note covers three increments: the authority ports (`runtime/src/a2a/files/transfer-authority.ts`), the storage ports (`runtime/src/a2a/files/transfer-storage.ts`) and the per-set notices (the set door in `runtime/src/a2a/files/transfer-notice.ts`). The round's lane record `lanes/03b-files.md` has the run logs.

## What the three modules decide

- **Who a set belongs to has one owner.** `resolveA2aTransferConversation(purpose)` turns the component's opaque purpose (`{ kind: "a2a-conversation", ref: <context key> }`) back into a live conversation, its grant and the ONE paired peer on the other end. `mayServe` asks it (is the signer that peer?) and `signedFetch` asks it (which origin may this instance call?), so serving and fetching cannot disagree. The counterparty is read from the grant, never from the request: the grantee on an incoming grant, the publication's host on an outgoing one. `@open` is refused in its own right.
- **`verifyRequest` proves WHO signed and nothing about what they may do.** It deliberately asks for no publication, because a host fetching a set from an importer uses no agent the importer published. That needed `authenticateA2aPeerRequest`, the authentication half of `authorizeA2aRequest`, split out in `a2a/service.ts`.
- **The public address an offer names is `resolveA2aExpectedOrigin()`, never the webhook's.** There are two public-address owners reading different variables. Offer the webhook's and every signed fetch of the manifest is refused `wrong_origin` after the offer looked fine.
- **A local refusal from `signedFetch` is answered as a 403 token `Response`,** because the component reads a throw as `interrupted` and retries it five times. A revoked grant does not get better on a retry.
- **`openSource` throws for a transient fault and refuses only for a permanent one,** because the component turns every refusal into a terminal `content_missing`. A throw from the workspace access layer is treated as a denial, permanently: that layer has no error class, so a broken store is indistinguishable from "no".
- **The destination the component stores is a handle, never a path:** the chat's session key plus the set id, re-resolved through `resolveA2aTransferDestination` on every `admitStorage`, `findExisting` and `publish`. Accepted edge: a chat moved to another project mid-transfer lands the rest of the set in the new workspace.
- **`publish` is the workspace's own upload commit** (`writeWorkspaceFileFromLocalPath`), which already owns containment, no symlinked component, staging beside the target, an identical file answered as done and a different one refused. The access check asks for `manage`, not `use`: no current destination can tell them apart, but `use` inside a Memory root is read access, so it must not be simplified.
- **A chat is told about a SET, once per state, in count and total size only.** One `a2a-transfer` entry per set per state per chat, keyed `a2a-transfer:<setId>:<state>`, `data.a2aTransfer = { set, state, side, filesTotal, filesDone, filesFailed, bytesTotal, bytesDone, reason?, folder?, names? }`. No file name is ever in model-visible text. `names` holds the local person's own names on the sending side, bounded, for a card only; a peer's names never enter an entry. Inbound `arrived` and `failed` and outbound `failed` go through `deliverSystemSessionInput` with `steerMode: "interrupt"`, only where the chat's agent is local; everything else is appended passively, and a chat that cannot be woken is still told passively under the same key.
- **`recovered` means one thing per side.** On the receiving side a set that was mid-fetch at a restart has resumed. On the sending side a set the chat was told had failed arrived after all (a late receipt).
- **Read a `publishedRef` only where the entry's own state is `arrived`** (`a2aTransferArrivedRefs`). The component once let a peer's manifest plant one on a failed entry; it has closed that, and the rule stays on this side too.

## Traps paid for

- **Two green mutations that look the same in a log are opposite findings.** One was a wrong mutation over a sound test (staleness has two belts in the signature library), one was a wrong test (every storage fixture's writer is the workspace's canonical OWNER, which answers before any link or need is read, so `manage` against `use` is unobservable). Only reading the code under the rule tells them apart.
- **Two belts on one rule mean no single mutation can bite.** "A `retrying` event is not told to the chat" stayed green under mutation because an entry with no sentence also fails to be written. The fix was to ask the rule's owner directly (`a2aTransferSetStateOf`), not to add a third belt. Likewise the in-memory "already said" is hidden behind the transcript's idempotency key on the passive path; it is only seen working alone on the waking path, which has no transcript key in a unit test.
- **`appendSystemEntry`'s idempotency is a scan of the transcript's trailing 1 MiB, not a uniqueness index.** Anything that must say a thing once across restarts needs its own memory or accepts a repeat once the first has left that window. The set door accepts it for `fetching` on a very long restarted transfer.
- **A green unit run is evidence for the tree it ran on.** Re-run on the final tree and compare the file's hash to the mutation battery's baseline before committing.
- **The heavy wrapper sets the vitest worker count itself.** `pnpm test -- <files> --maxWorkers=2` under it fails with "Expected a single value for option --maxWorkers, received [2, 2]"; leave the flag off under the wrapper and keep it for a bare `npx vitest run`.
- **`isA2aTwoInstanceTestMode` needs both variables** (`PLAYER_ONE_TEST_HARNESS_PROVIDER=1` and the round's own). Setting one opens nothing.
- **`createInstanceTransfer` calls `ports.localPeerId()` at construction,** and `getSelfA2aPeer()` is null until the async `ensureSelfA2aPeer()` has run. Boot must await that before building the component.

## Not proved

The throw arm of `openSource`; `publish`'s `ENOSPC` and `unavailable` arms; the project arm of the destination through `publish`; a jail's own filesystem view of the inbox; the waking notice against a running gateway's real queue (the unit test doubles that one door and asserts what it is handed). The component has never run against these ports end to end: that is the two-instance journey, which waits on the component's loopback option being wired by the assembly.

## Current retrieval

- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
