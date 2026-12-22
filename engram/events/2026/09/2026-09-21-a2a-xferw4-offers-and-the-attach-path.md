> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A file transfer: the assembly, the notice author, offers both ways and the attach path (2026-09-21)

Lanes `{xferw3}` (commits D and E, which its own note does not cover) and `{xferw4}` of the A2A sharing round. Read with `engram/events/2026/09/2026-09-21-a2a-xferw-transfer-adapter-ports-and-set-notices.md`, which covers the ports and the set notices.

## What exists

- `runtime/src/a2a/files/instance-transfer-adapter.ts` assembles the A2A consumer of `runtime/src/instance-transfer/` (an external builder's folder: never edit it, ask for what you need). It owns the ONE timer the feature gets (`touch()` about once a minute while `list({ active: true })` is non-empty, never awaited), the cap (eight open inbound sets per peer, counted from the component's rows, accepts taken one at a time), a late-bound remembered `purposeOf`, and boot (`installA2aInstanceTransfer()` returns at once; `getA2aInstanceTransfer()` boots on first use and answers null with no identity).
- A fourth remote-author kind, `notice` (`sessions/remote-author.ts`, `buildNoticeRemoteAuthor`): this instance's own news delivered through the PEER's door (`deliverA2aPeerSessionInput`, `remote_peer` provenance) so the woken turn has exactly a peer turn's tools. The typed `a2a-transfer` entry is always passive, because a typed entry carries system authority and a peer decides when it fires. The wake is a second input, only where the chat's agent is local, only for inbound arrived or failed and outbound failed.
- The offer rides ONE standard A2A file part (`a2a/wire/transfer-offer.ts`): `url` is the manifest address, `mediaType` is `application/json`, the component's offer sits whole under the `player-one.a2a` metadata key as `transfer`, carried as `unknown`. The component's `accept()` is its only validator.
- Importer to host the part is on the outgoing message and `transport/server-handler.ts` `deliver()` hands it to `notifyA2aArtifact` only after the ingress took the message. Host to importer it is an `artifactUpdate` frame from `transport/reply-stream.ts`, whose one optional `offeredFiles` dependency only the paired route is given (`gateway/player-one-http/routes.ts`), so a public link's stream carries no file by construction. `conversation/reconcile.ts` hands `task_artifact` on, so a late reply carries its files too.
- ONE observer takes an offer, registered inside `installA2aInstanceTransfer()`. It reads the peer off the notice's GRANT (`resolveA2aGrantPeerId`) and the adapter's `accept` independently refuses unless `resolveA2aTransferConversation` names that same peer. A refused offer is said once in the receiving chat as a `failed` set that never began, from the offer's well-formed CLAIM (`files/transfer-offer-claims.ts` is the one owner of the two peer-claimed numbers).
- The attach path is `files/conversation-files-offer.ts`. A person's `<chat-attachments>` manifest is lifted out by its one codec in `chat.send`'s remote branch and never crosses. A `workspace://` link in the sender's OWN words (a hosted agent's projected reply, a local person's message) is lifted into the set with the one parser and REPLACED in the crossing text by the file's plain name, or `<name> (not sent)`. The local transcript keeps the original. Attachments are required (the send is refused `files_not_offered`), links are skippable and counted in the sending entry's `skipped`.
- `files/transfer-relative-paths.ts` takes the WHOLE list and returns names the component will take: paths kept relative to what the set shares, case aliases and file-against-folder collisions numbered, one folder spelling. Its test holds every output against the component's own `safeRelativePath`.

## Operator rulings of the day worth keeping

- Nothing of ours is ever written INSIDE a peer's message text. News about a message is a typed system entry beneath it, in whatever language the message is in. An attachment-only message delivers no user turn at all: words are never invented for a peer.
- What crosses to another instance must not contain links that only work on the local machine.
- No new agent tool for files: the existing attach path becomes a transfer when the conversation is remote, by structure and never by reading prose.

## Traps paid for

- `runPlayerOneDbWrite` runs a write inside the caller's synchronous prefix when the write lock is free, so two "concurrent" calls serialise by accident in a unit test. To see the real interleaving hold `BEGIN IMMEDIATE` from a second `DatabaseSync` on `resolvePlayerOneDbPath()` across the calls, then roll back.
- `appendSystemEntry` prefixes the stored text with `[system] `. A test comparing an entry's stored text with a sentence must know it, and nothing delivered through a peer's door may carry it.
- The component says `offered` from inside `offer()`, before its caller knows the set id. Whatever must be known at that event (the person's own file names for the entry) has to be bound from the event itself: the adapter takes offers one at a time and binds `namesBeingOffered` in `onEvent`.
- The component's `TransferStatus` does not carry an outbound set's offer back, so an offer made on a HOST and not yet put on a reply stream cannot be re-sent after a restart: it sits `offered` until its TTL and fails `expired`. Un-answered offers live in a bounded in-memory map. Asked of the builder.
- A length cut that counts UTF-16 units can halve a surrogate pair, and the component refuses a lone surrogate, so a name of 200 emoji refused the whole set until the cleaner ran twice.
- A streaming client sees a refused `message/stream` as `uncertain`, not `refused`. A test about what the HOST did must assert on the host.
- Under the round's `heavy.sh`, `pnpm test -- <files>` must not be given `--maxWorkers`; oxlint prints nothing when clean.
- The browser uploads a chat attachment into the chat AGENT's own workspace (`ui/src/lib/chat-attachment-store.ts` `resolveAgentWorkspaceId`). An imported agent has none, so a remote chat uploads into the default agent's workspace, which is also the actor its files are shared under.

## Not proved when this was written

No set had completed through the ports: the two-instance journey was still to be built. The default-agent sending arm and an offer on an outgoing grant were not unit-tested.

## Current retrieval

- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
