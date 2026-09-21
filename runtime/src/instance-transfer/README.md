# Instance transfer

A consumer-owned, authenticated pull of a set of files between two Easy instances. Import only `index.ts`. The component does not import A2A, deliver offers, resolve workspaces, speak to users, or schedule maintenance. It runs transfers in the background and persists their progress in `easy.db`.

## Wiring a consumer

Create one component at boot with `createInstanceTransfer(ports)`. Register its `handleRequest` using `registerInstanceTransferHandler(component.handleRequest)`; retain the returned unregister function for shutdown. The existing `serve_file` route dispatches `/__files__/xfer_…` before bearer-file handling and fails closed when no consumer is registered. Call `touch()` at boot and when a conversation with pending work is used. It settles interrupted rows, resumes due transfers, posts due receipts, and reaps abandoned partials. It resolves when that pass finishes. No retry or maintenance timer is created; request deadlines still bound network operations.

The optional second argument `{ db, tempRoot, allowLoopbackHttp }` is for isolated tests only. Production omits it: writes use the normal `easy.db` owner and write slot, and staging uses `resolveManagedEasyTmpDir()`, the existing canonical managed-temp resolver. A test database must have passed `migrateEasyDb`. The test temp root must be a private, real directory. The component never closes a supplied database. `allowLoopbackHttp: true` additionally accepts HTTP origins whose host is a loopback IP literal (IPv4 or IPv6), for two gateways tested on one machine. Hostnames, including `localhost`, and non-loopback HTTP remain refused. Both offer and accept enforce this; production remains HTTPS-only.

| Port | Contract | A2A adapter |
| --- | --- | --- |
| `localPeerId()` | Stable identity of this instance. Both offer and accept refuse that peer with `self_transfer`. | The paired-instance identity owner. |
| `verifyRequest(req, body)` | Authenticate the exact request, including the receipt body. Return the verified peer ID or refuse. Called before any set lookup. | RFC 9421 verification in `a2a/request-auth.ts`, paired peers only. |
| `signedFetch(peerId, url, init)` | Sign each request; pin the approved peer origin and resolved destination, enforce SSRF policy, honor abort signals, reject redirects, and preserve response bytes. | `a2a/outbound-fetch.ts` under that peer's policy. |
| `publicBaseUrl()` | Public HTTPS origin, without credentials, path, query or fragment; null refuses offers. | The gateway's public-address owner. |
| `mayServe({ peerId, setId, purpose })` | Check current authority on every manifest, file, HEAD and receipt request. | A live paired connection grant in either direction and a conversation belonging to it. Always refuse `@open`. |
| `openSource(sourceRef)` | Return `{ handle: FileHandle }` opened read-only under local authority, or a refusal. Ownership of the open descriptor passes to the component; it always closes it. The reference must resolve after restart. | Resolve workspace files under the sending actor's `requireWorkspaceFileAccess`; keep the share-time authority and stable source reference in the adapter. Never resolve under the peer's authority. |
| `admitStorage(bytes, destination)` | Atomically reserve publication capacity for the whole outstanding set, before any file GET. Return a reservation with `release()` and `revalidate({ partialBytes, publishBytes })`, or a refusal. Revalidation must not acquire another reservation. The component separately reserves staging capacity using shared `infra/storage-admission.ts`; reserve only publication space in this port. | Use the shared admission evaluator against the locally resolved destination and quotas, with peak additional publication bytes. |
| `findExisting({ destination, relativePath, sha256, length })` (optional) | Return a local `publishedRef` only for a verified content match. A trusted stored digest or a newly computed hash qualifies; name/length alone never do. Omission disables skipping. | Look up files under the receiving workspace's local authority. |
| `publish({ tempPath, relativePath, destination })` | Publish the fully verified partial atomically and idempotently, without following symlinks or overwriting unrelated files; return a local reference or a refusal. The component removes its partial afterwards. | The workspace's atomic file writer, fixed conversation inbox, default agent authority. The destination is locally chosen, never a peer-supplied absolute path. |
| `onEvent(event)` | Observe durable transfer state. Exceptions are contained and logged. Do not use events as a durable message queue: after restart read `status(setId)` to reconcile the consumer's UI. | Upsert one `a2a-transfer` entry per set in each chat. |
| `now()` (optional) | Millisecond clock, primarily for deterministic retry/expiry tests. | Omit in production. |

`TransferReservation` and the other port types are exported from `index.ts`. The consumer remains responsible for local authorization, destination containment, atomic publication, and approved-origin networking. Neither a transfer URL nor a digest is a credential.

## Offer, accept and observe

```ts
const result = await transfer.offer({
  toPeerId,
  purpose: { kind: "conversation", ref: conversationKey },
  files: [{ sourceRef: stableLocalSourceReference, relativePath: "notes/readme.txt" }],
});
if (result.ok) {
  // Carry this value over the consumer's already authenticated message channel.
  await deliverOffer(result.offer);
}

const accepted = await transfer.accept({
  fromPeerId,
  offer: receivedOffer,
  purpose: { kind: "conversation", ref: localConversationKey },
  destination: locallyResolvedInbox,
});
```

Offers are small JSON values: `{ v: 1, setId, manifestUrl, manifestSha256, fileCount, totalBytes }`. The component generates a random 256-bit set ID. A repeated identical accept returns the same set; changing peer, digest, URL, counts, purpose or destination under that ID is refused. Accept records the validated offer and returns promptly. Manifest validation, storage admission and file downloads run behind it. A manifest with an unsafe path refuses the entire set before local destination lookup or admission.

A2A carries the offer in the outgoing file part (importer to host), or an `artifactUpdate` reply frame (host to importer). Accepted files' local `publishedRef` values become ordinary references on the delivered message. No agent tool or model-visible download URL is needed. A2A integration and removal of the old per-file implementation are separate coordinator work.

Events carry `setId`, direction, the local opaque purpose, file and byte counts, and per-file index/state/refusal/outcome. Their types are `offered`, `fetching`, `arrived`, `failed`, and `recovered`. A set-level refusal token is also present when the manifest or admission failed before per-file work. Names and raw remote errors never enter events or logs. Local published references are available only through `status()`, not in events; this prevents a reference containing a peer-chosen name from entering an event as raw text. `skipped_identical` counts as arrived and appears in both events and receipts. `status` has the same progress plus transfer state and receipt state. `filesDone` counts successful entries; failed sets can still contain successfully published files.

A sender becomes `fetching` when it first serves a file and becomes `arrived` only after an authenticated receipt confirms every entry. An absent receipt is unconfirmed, even if every HTTP response finished. A duplicate receipt makes no change. A later per-file success supersedes failure once; success is never replaced by failure. The receiver durably retries an unacknowledged receipt with bounded backoff. `receipt: stopped` means its retry budget ended, not that delivery failed. An invalid manifest has no trustworthy per-file receipt, so its receiver records failure locally without inventing outcomes for the sender.

`cancel(setId)` stops local receiving work and cleans its partials; published files remain. If cancellation races with an atomic publication already inside the consumer, its successful reference is still recorded. `revoke({ peerId })` or `revoke({ purpose })` stops serving matching outbound sets. Revocation preserves previously confirmed arrival history. Neither deletes source files. Consumers should reconcile state after either operation.

## Wire and integrity

All three operations use the existing public ingress:

- `GET /__files__/xfer_<setId>/manifest`: digest-pinned, versioned JSON with each relative path, byte length, SHA-256 and media type.
- `GET|HEAD /__files__/xfer_<setId>/f/<index>`: identity-encoded file bytes with a strong digest ETag, single RFC byte range, content length and range. HEAD validates the source too. An incompatible `If-Range` refuses rather than widening to a full response.
- `POST /__files__/xfer_<setId>/receipt`: version, set ID, manifest digest and one validated outcome per file index. `204` acknowledges durable receipt processing.

At offer time the component hashes an open descriptor in fixed-size chunks, recording filesystem identity and whole-file identity in one pass. Every served chunk is read through an open descriptor, verified in bounded memory, and sent from that same buffer. Changed or missing content fails only that entry. Metadata-only mtime changes do not replace content verification. This is content pinning, not a retained filesystem snapshot.

The receiver validates the offer, manifest digest, counts, totals, safe paths and per-file ceilings before data transfer. It admits the whole outstanding set, runs at most four file downloads, rechecks capacity while writing, resumes with a range, checks the complete file hash, and only then calls `publish`. Completed entries are not refetched after restart. Active partials have process-wide locks; partials use local-identity/set/index names, private modes and no-follow opens. A partially completed publish must be safe to repeat across a crash; the optional digest lookup provides the fast path.

Paths are refused, never repaired: no absolute paths, traversal, empty segments, backslashes, controls, format/bidi characters, reserved device names, non-NFC spellings, trailing dot/space, case aliases or file/directory collisions. Media types use a bounded token grammar. Only typed refusal tokens cross the route; errors never include paths or exception text.

## Limits and refusal tokens

`contract.ts` owns every component limit: 1,000,000,000 bytes per file, 1 MiB verification chunks, four concurrent files per set, 12-hour default and maximum offer TTL, five transfer attempts and five receipt attempts, exponential backoff from one second to one minute, a 30-second idle deadline and one-hour request deadline, 16 MiB JSON bodies, 1,024-byte relative paths, 30 charged refusals per authenticated peer per minute, and seven-day abandoned-partial retention. There is no separate file-count ceiling; the manifest byte limit bounds metadata memory. Storage reserve policy belongs to `infra/storage-admission.ts`, not this component.

`REFUSALS` in `contract.ts` is the token vocabulary. `interrupted`, `busy`, and `unavailable` are retryable. All other tokens are terminal for that attempt's affected entry or set: `invalid_offer`, `invalid_manifest`, `unsafe_path`, `no_public_address`, `self_transfer`, `unauthorized`, `unknown_set`, `expired`, `revoked`, `cancelled`, `content_missing`, `content_changed`, `file_too_large`, `storage_refused`, `destination_unavailable`, `range_not_satisfiable`, `range_not_honoured`, `hash_mismatch`, `length_mismatch`, `invalid_receipt`, and `method_not_allowed`.

Unknown sets and sets owned by another peer use the same peer-filtered indexed lookup, refusal and rate-limit charge. Backpressure and method refusals do not spend the peer bucket. Successful requests clear it only after acceptance.

## Verification

Run the named `src/instance-transfer/*.test.ts` files together with `src/easy-db/sqlite-write-census.test.ts` and `src/plugin-sdk/plugin-graph-budget.test.ts` through the repository test wrapper and shared run lock. Stage new writer modules before the census, which reads the Git index. Type-check with the shipping compiler and run scoped type-aware oxlint plus the path-comparison and wire-header guards. No runtime build is needed for these source tests.

The test consumer uses real loopback HTTP sockets behind a transport adapter that pins the test peer's HTTPS origin and authenticates requests with a generated shared secret. Each peer has its own SQLite database and private staging/destination directories. Both directions transfer 240 small files, an empty file and a multi-chunk large file. The restart test forks a separate receiver, kills it with SIGKILL after durable partial progress, reopens the sender database and starts a fresh receiver against the saved database. Completed files are not fetched again, the partial resumes by range, and the receipt confirms completion.

The mutation proof deliberately broke each of these guards independently and observed an assertion failure: safe paths, manifest digest, verified chunk buffers, descriptor inode identity, final whole-file digest, self-transfer refusal, per-request authority, peer-filtered lookup, authentication before lookup, receipt success monotonicity, required range response, whole-set storage admission, and bounded attempts. Each source file was restored byte-for-byte after its mutation. The final unmodified test batch is the green restoration check. Fault tests also cover storage loss during transfer, duplicate and lost receipts, bounded receipt retries, source mutation, cancellation/publication races, no-follow partials, request concurrency, stale-partial cleanup and a positive-control log-transport check for private text leakage.
