# Instance transfer

A consumer-owned, authenticated pull of a set of files between two Easy instances. Import only `index.ts`. The component does not import A2A, deliver offers, resolve workspaces, speak to users, or schedule maintenance. It runs transfers in the background and persists their progress in `easy.db`.

## Wiring a consumer

Create one component at boot with `createInstanceTransfer(ports)`. Register its `handleRequest` using `registerInstanceTransferHandler(component.handleRequest)`; retain the returned unregister function for shutdown. The existing `serve_file` route dispatches `/__files__/xfer_…` before bearer-file handling and fails closed when no consumer is registered. Call `touch()` at boot and when a conversation with pending work is used. It settles interrupted rows, resumes due transfers, posts due receipts, expires old offers, and prunes terminal sets. A pass processes at most 100 due sets. Concurrent calls, including factories sharing the same database connection, return the very same running promise. With nothing due, a pass makes one indexed SQLite query and does not hydrate any files. The first pass and then at most once an hour also inspect the staging directory for abandoned partials; only stale candidates require an indexed set lookup. No filesystem scan runs on other idle calls. Its promise resolves only after that pass's transfers and receipts finish. Consumers must not await it on a boot, HTTP or chat response path; start it in the background and handle a rejected maintenance promise. Tests and explicit maintenance callers may await it to settle the pass. No retry or maintenance timer is created; request deadlines still bound network operations.

The optional second argument `{ db, tempRoot, allowLoopbackHttp }` is for isolated tests only. Production omits it: writes use the normal `easy.db` owner and write slot, and staging uses `resolveManagedEasyTmpDir()`, the existing canonical managed-temp resolver. A test database must have passed `migrateEasyDb`. The test temp root must be a private, real directory. The component never closes a supplied database. `allowLoopbackHttp: true` additionally accepts HTTP origins whose host is a loopback IP literal (IPv4 or IPv6), for two gateways tested on one machine. Hostnames, including `localhost`, and non-loopback HTTP remain refused. Both offer and accept enforce this; production remains HTTPS-only.

| Port | Contract | A2A adapter |
| --- | --- | --- |
| `localPeerId()` | Stable identity of this instance. Both offer and accept refuse that peer with `self_transfer`. | The paired-instance identity owner. |
| `verifyRequest(req, body)` | Authenticate the exact request, including the receipt body. Return the verified peer ID or refuse. Called before any set lookup. | RFC 9421 verification in `a2a/request-auth.ts`, paired peers only. |
| `signedFetch(peerId, url, init)` | Sign each request; pin the approved peer origin and resolved destination, enforce SSRF policy, honor abort signals, reject redirects, and preserve response bytes. Throw the exported `new TransferFetchRefusal(token)` for a local policy refusal before sending: it is terminal even for a normally retryable token. Other transport throws remain retryable. | `a2a/outbound-fetch.ts` under that peer's policy. |
| `publicBaseUrl()` | Public HTTPS origin, without credentials, path, query or fragment; null refuses offers. | The gateway's public-address owner. |
| `mayServe({ peerId, setId, purpose })` | Check current authority on every manifest, file, HEAD and receipt request. | A live paired connection grant in either direction and a conversation belonging to it. Always refuse `@open`. |
| `openSource(sourceRef)` | Return `{ handle: FileHandle }` opened read-only under local authority, or a refusal. Ownership of the open descriptor passes to the component; it always closes it. The reference must resolve after restart. | Resolve workspace files under the sending actor's `requireWorkspaceFileAccess`; keep the share-time authority and stable source reference in the adapter. Never resolve under the peer's authority. |
| `admitStorage(bytes, destination)` | Atomically reserve publication capacity for the whole outstanding set, before any file GET. Return a reservation with `release()` and `revalidate({ partialBytes, publishBytes })`, or a refusal. Revalidation must not acquire another reservation. The component separately reserves staging capacity using shared `infra/storage-admission.ts`; reserve only publication space in this port. | Use the shared admission evaluator against the locally resolved destination and quotas, with peak additional publication bytes. |
| `findExisting({ destination, relativePath, sha256, length })` (optional) | Return a local `publishedRef` only for a verified content match. A trusted stored digest or a newly computed hash qualifies; name/length alone never do. Omission disables skipping. | Look up files under the receiving workspace's local authority. |
| `publish({ tempPath, relativePath, destination })` | Publish the fully verified partial atomically and idempotently, without following symlinks or overwriting unrelated files; return a local reference or a refusal. The component removes its partial afterwards. | The workspace's atomic file writer, fixed conversation inbox, default agent authority. The destination is locally chosen, never a peer-supplied absolute path. |
| `onEvent(event)` | Observe durable transfer state. Synchronous throws and rejected promises are contained and logged. Do not use events as a durable message queue: after restart use `list({ purpose })` and `status(setId)` to reconcile the consumer's UI. | Upsert one `a2a-transfer` entry per set in each chat. |
| `now()` (optional) | Millisecond clock, primarily for deterministic retry/expiry tests. | Omit in production. |

A `TransferFetchRefusal` while fetching the manifest fails the set; during a file request it fails only that entry, so eligible siblings can finish. During receipt posting it stops receipt retries while preserving the files' verified outcomes; the sender remains unconfirmed. All three decisions survive restart. The class accepts only refusal tokens and sanitizes invalid runtime values. For example, a consumer can `throw new TransferFetchRefusal("revoked")` when its conversation is no longer authorized.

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

Offers are small JSON values: `{ v: 1, setId, manifestUrl, manifestSha256, fileCount, totalBytes }`. The component generates a random 256-bit set ID. A repeated identical accept returns the same set; changing peer, digest, URL, counts, purpose or destination under that ID is refused. Accept records the validated offer and returns promptly. Manifest validation, storage admission and file downloads run behind it. A manifest with an unsafe path refuses the entire set before local destination lookup or admission. Only validated manifest fields enter file rows; extra remote keys cannot set local references or outcomes. Offers and manifests are limited to 2,000 files, including empty files. This reviewed denial-of-service ceiling supersedes the original plan's unlimited file count.

A2A carries the offer in the outgoing file part (importer to host), or an `artifactUpdate` reply frame (host to importer). Accepted files' local `publishedRef` values become ordinary references on the delivered message. No agent tool or model-visible download URL is needed. A2A integration and removal of the old per-file implementation are separate coordinator work.

`list({ purpose?, peerId?, direction?, active? })` returns at most 200 statuses, newest change first (set ID breaks ties). Its query type `TransferListQuery` is exported from `index.ts`. Filters combine; `active: true` includes retryable receiving work and pending receipts with attempts remaining, even when the files have arrived. Expired grants are inactive unless their receipt still needs retrying. `status(setId)` returns one set's full file picture; neither operation starts work. `list({ ..., summary: true })` returns `TransferSummary` values: the same set-level status and counts with no `files` array. Its counts come from one grouped statement over the file table's state and byte columns for all the listed sets, so no file document is read or parsed; use it for anything that runs often, such as a timer or a per-peer count. An OUTBOUND set's status, list entry and summary carry its own `offer`, so a consumer that made an offer and could not yet deliver it (or restarted first) can send the same value again; an inbound set never carries one, and events never do. The offer is not a credential.

Events carry `setId`, direction, the local opaque purpose, `filesDone`, `filesFailed`, `filesTotal`, `bytesDone`, `bytesTotal`, transfer `state`, receipt state and `retryAt`. The `files` array contains only failed or `skipped_identical` entries, with index, state, byte count, token and outcome. Ordinary successful and pending entries never inflate events. A set-level refusal token is also present when the manifest or admission failed before per-file work. Names and raw remote errors never enter events or logs. Local published references are available only through status/list. `skipped_identical` counts as arrived and appears in both events and receipts. `filesDone` counts successful entries; failed sets can still contain successfully published files.

Emission rules: `offered` is emitted once when a side creates a set, never on duplicate acceptance. `arrived` is emitted when the receiver finishes successfully or the sender first confirms complete success; a late success after a failure uses `recovered` instead on the sender. Duplicate receipts emit nothing. `failed` reports terminal failure, cancellation or revocation; new receipt outcomes may update a failed set again. Cancellation has one emitter, even when it interrupts a worker. `recovered` also reports resuming an interrupted receive. `fetching` is progress: first when work starts, then only after BOTH three seconds and another five percentage points of progress since its last emission; this throttle is shared across factories on the same database. `retrying` is emitted once each time a receive or receipt attempt parks for retry, with its durable `retryAt` timestamp; this event bypasses progress throttling. Status/list return the same timestamp (null when no retry is scheduled). The consumer may use one coarse timer of its own to call `touch()` when work becomes due. Completion events bypass throttling. These callbacks are best-effort notifications, not an exactly-once delivery queue: a crash can happen between persistence and notification, so consumers reconcile via list/status after restart.

Terminal history is retained for 30 days after its last set change, then `touch()` prunes it and its file rows in batches of at most 100 sets. Terminal means arrived, permanently failed or attempts exhausted, cancelled, revoked, or expired, with no pending receipt still within its retry budget. The retention recheck runs under the write lock, so a fresh outcome cannot be deleted by an earlier maintenance selection. Upgraded rows without an update timestamp start their retention clock at migration. Source and published files are never pruned by history retention.

A sender becomes `fetching` when it first serves a file and becomes `arrived` only after an authenticated receipt confirms every entry. An absent receipt is unconfirmed, even if every HTTP response finished. A duplicate receipt makes no change. A later per-file success supersedes failure once; success is never replaced by failure. The receiver durably retries an unacknowledged receipt with bounded backoff. `receipt: stopped` means its retry budget ended, not that delivery failed. An invalid manifest has no trustworthy per-file receipt, so its receiver records failure locally without inventing outcomes for the sender.

`cancel(setId)` stops local receiving work and cleans its partials; published files remain. If cancellation races with an atomic publication already inside the consumer, its successful reference is still recorded. `revoke({ peerId })` or `revoke({ purpose })` stops serving matching outbound sets. Revocation preserves previously confirmed arrival history. Neither deletes source files. Consumers should reconcile state after either operation.

Checkpoint writes update only one file row's numeric offset, never the set JSON or another file. Checkpoints and repeated storage revalidation require both 4 MiB of additional data and two seconds since the previous checkpoint; the actual partial length is authoritative on restart, so a persisted offset may lag. File outcomes write only that file, while set rows change only for set-level state, attempts, manifest or receipt changes. Storage is also revalidated before the first read and before publication. In-flight accounting uses actual bytes written, independently of checkpoint cadence. The pre-byte reconciliation writes its changed files in one transaction. The manifest has a separate write-once column and never rides subsequent set metadata updates.

## Wire and integrity

All three operations use the existing public ingress:

- `GET /__files__/xfer_<setId>/manifest`: digest-pinned, versioned JSON with each relative path, byte length, SHA-256 and media type.
- `GET|HEAD /__files__/xfer_<setId>/f/<index>`: identity-encoded file bytes with a strong digest ETag, single RFC byte range, content length and range. HEAD validates the source too. An incompatible `If-Range` refuses rather than widening to a full response.
- `POST /__files__/xfer_<setId>/receipt`: version, set ID, manifest digest and one validated outcome per file index. `204` acknowledges durable receipt processing.

Receipt bodies have a separate 256 KiB ceiling, a declared-length precheck, a ten-second total read deadline, and at most four concurrent unauthenticated reads across the process. Oversized, dripping or excess requests are refused before verification or set lookup. Byte-serving expiry does not block authenticated receipts; current authority and revocation still do. Only authority refusals spend the authenticated peer budget, so moved files and disconnected streams cannot exhaust it.

At offer time the component hashes an open descriptor in fixed-size chunks, recording filesystem identity and whole-file identity in one pass. Every served chunk is read through an open descriptor, verified in bounded memory, and sent from that same buffer. Changed or missing content fails only that entry. Metadata-only mtime changes do not replace content verification. This is content pinning, not a retained filesystem snapshot.

The receiver validates the offer, manifest digest, counts, totals, safe paths and per-file ceilings before data transfer. It admits the whole outstanding set, runs at most four file downloads, rechecks capacity while writing, resumes with a range, checks the complete file hash, and only then calls `publish`. Completed entries are not refetched after restart. Active partials have process-wide locks; partials use local-identity/set/index names, private modes and no-follow opens. A partially completed publish must be safe to repeat across a crash; the optional digest lookup provides the fast path.

Paths are refused, never repaired: no absolute paths, traversal, empty segments, backslashes, controls, format/bidi characters, reserved device names, non-NFC spellings, trailing dot/space, case aliases or file/directory collisions. Media types use a bounded token grammar. Only typed refusal tokens cross the route; errors never include paths or exception text.

## Limits and refusal tokens

`contract.ts` owns every component limit: 1,000,000,000 bytes per file, 1 MiB verification chunks, four concurrent files per set, 12-hour default and maximum offer TTL, five transfer attempts and five receipt attempts, exponential backoff from one second to one minute, a 30-second idle deadline and one-hour request deadline, 16 MiB manifests and 256 KiB receipt bodies, 1,024-byte relative paths, 30 charged refusals per authenticated peer per minute, and seven-day abandoned-partial retention. Sets are capped at 2,000 files. Checkpoints and repeated capacity checks require 4 MiB and two seconds; progress requires three seconds and five percentage points. Terminal rows retain for 30 days, maintenance handles at most 100 sets per pass, and list returns at most 200 statuses. Storage reserve policy belongs to `infra/storage-admission.ts`, not this component.

`REFUSALS` in `contract.ts` is the token vocabulary. `interrupted`, `busy`, and `unavailable` are retryable. All other tokens are terminal for that attempt's affected entry or set: `invalid_offer`, `invalid_manifest`, `unsafe_path`, `no_public_address`, `self_transfer`, `unauthorized`, `unknown_set`, `expired`, `revoked`, `cancelled`, `content_missing`, `content_changed`, `file_too_large`, `storage_refused`, `destination_unavailable`, `range_not_satisfiable`, `range_not_honoured`, `hash_mismatch`, `length_mismatch`, `invalid_receipt`, and `method_not_allowed`.

Unknown sets and sets owned by another peer use the same peer-filtered indexed lookup, refusal and rate-limit charge. Backpressure and method refusals do not spend the peer bucket. Successful requests clear it only after acceptance.

## Verification

Run the named `src/instance-transfer/*.test.ts` files together with `src/easy-db/sqlite-write-census.test.ts` and `src/plugin-sdk/plugin-graph-budget.test.ts` through the repository test wrapper and shared run lock. Stage new writer modules before the census, which reads the Git index. Type-check with the shipping compiler and run scoped type-aware oxlint plus the path-comparison and wire-header guards. No runtime build is needed for these source tests.

The test consumer uses real loopback HTTP sockets behind a transport adapter that pins the test peer's HTTPS origin and authenticates requests with a generated shared secret. Each peer has its own SQLite database and private staging/destination directories. Both directions transfer 240 small files, an empty file and a multi-chunk large file. The restart test forks a separate receiver, kills it with SIGKILL after durable partial progress, reopens the sender database and starts a fresh receiver against the saved database. Completed files are not fetched again, the partial resumes by range, and the receipt confirms completion.

The mutation proof deliberately broke each of these guards independently and observed an assertion failure: safe paths, manifest digest, verified chunk buffers, descriptor inode identity, final whole-file digest, self-transfer refusal, per-request authority, peer-filtered lookup, authentication before lookup, receipt success monotonicity, required range response, whole-set storage admission, and bounded attempts. Each source file was restored byte-for-byte after its mutation. The final unmodified test batch is the green restoration check. Fault tests also cover storage loss during transfer, duplicate and lost receipts, bounded receipt retries, source mutation, cancellation/publication races, no-follow partials, request concurrency, stale-partial cleanup and a positive-control log-transport check for private text leakage.

### Follow-up performance proof

The 2026-09-21 before/after measurement transferred a real 300-file set over sockets between separate SQLite databases: 299 files of 4 KiB and one 16 MiB file, 18,001,920 bytes total, verifying every published byte and both sides' confirmed outcome. The delivered `45224e405` component took 12,119 ms; this implementation took 4,038 ms. Maximum observed event-loop delay fell from 73.99 ms to 40.04 ms (99th percentile: 20.76 ms to 14.01 ms). Receiver file rows read fell from 837,000 to 3,300, set-write statements from 1,333 to 6, and bytes bound to set-write parameters from 72,962,118 to 54,988. Receiver events fell from 730 carrying 218,400 file entries to 3 carrying no ordinary file entries. These byte counts are SQL parameters, not physical disk writes. The measurement ran on the shared development machine and is not a timing threshold in tests.

`maintenance.test.ts` counts actual changed rows: 100 checkpoints issue only 100 direct numeric updates, reading no other rows and writing zero set parameters; 300 file outcomes then write only their 300 file rows. A separate assertion proves the manifest is written once and absent from subsequent set-update parameters. It also checks query plans, retention versus live receipts, the idle query count and shared promise, bounded restart listing, expiry and idle-boot partial reaping. `checkpoint.test.ts` uses real sockets to require both byte and time floors. The existing SIGKILL proof still resumes from an on-disk partial with its completed sibling untouched. Fourteen new independent mutations were detected for retention, checkpoint cadence, manifest field isolation, each file-count entry point, Unicode names, receipt length/deadline/concurrency guards and worker settlement; every source was restored before the green regression run. The loopback option separately detected both opt-in and host-boundary mutations.

### Review decisions

- N1: Receipts remain admissible after byte-serving expiry, subject to current authority and revocation.
- N2: Only authority refusals spend the peer bucket; content changes, missing sources and disconnects do not.
- N5: `touch()` retains its settling promise; consumers must start it in the background rather than awaiting it on interactive or boot paths.
- N9: Line/paragraph separators and lone surrogates are refused along with control and bidi characters.
- N10: First serving emits fetching; touch settles expired outbound offers with an explicit token.
- N12: All workers settle before cleanup or reservation release, including a persistence failure in one worker.
- N13: Rejected asynchronous observers are contained just like synchronous throws.

### Follow-up closure ledger (2026-09-21)

The first batch is `45224e405` (6), `a6bfd13af` (8), and `c3c31c5ef` (1–5, 7, X1–X4 and the seven N decisions). All are closed in the component. Item 9 is the subsequent typed-refusal change. The table names the regression proof, not a claim of a deployed A2A journey; that integration belongs to the coordinator.

| Item | Status and proof |
| --- | --- |
| 1 | Closed. `maintenance.test.ts` pins exception-only event entries and both progress floors; `review.test.ts` pins retry events. Lifecycle notifications are best effort, as specified above, not a durable exactly-once queue. |
| 2 | Closed. `maintenance.test.ts` pins 30-day retention, last-change recheck under the write lock, bounded batches, file deletion and pending-receipt protection. Both retention mutations failed. |
| 3 | Closed. `maintenance.test.ts` checks actual SQLite query plans for due work, receipt, expiry, retention, peer and purpose queries. |
| 4 | Closed. `maintenance.test.ts` pins listing after restart, the bound, newest-first order, combined filters and pending receipts counted as active. |
| 5 | Closed. `maintenance.test.ts` asserts promise identity for concurrent `touch()` calls and one indexed query on an idle pass. The first/hourly partial reaper exception and settling-promise cost are documented above. |
| 6 | Closed in `45224e405`. `loopback.test.ts` transfers through real HTTP origins and pins default HTTPS policy plus loopback-only opt-in at offer and accept; both boundary mutations failed. |
| 7 | Closed. `maintenance.test.ts` pins a checkpoint's single numeric UPDATE, no SELECT, zero set-write parameters, and a write-once manifest column. The pre-byte reconciliation changes all entries in one store transaction. `checkpoint.test.ts` pins both byte/time floors and bounded revalidation using real sockets; both cadence mutations failed. The measured real 300-file before/after event-loop and SQL costs are recorded immediately above. |
| 8 | Closed in `a6bfd13af`. The folder's own guard is now `src/infra/docker-context-imports.test.ts`, which reads the real root and runtime ignore patterns and checks every relative import in `src/`, `test/` and `extensions/`; `restart.test.ts` runs the renamed harness. The coordinator additionally records a successful real Docker image build of main at `ef3c30290` in the follow-up channel (14:56Z). |
| 9 | Closed. `fetch-refusal.test.ts` exercises the exported `TransferFetchRefusal` at manifest, file and receipt stages, verifies no request leaves for that operation, no retries even after restart, sibling success and cleanup. It includes normally retryable tokens to pin explicit terminal intent. Generic throws still retry; invalid runtime tokens are sanitized. Independent manifest, file and receipt terminal-refusal mutations each failed assertions, followed by a green restored run. |
| X1 | Closed. `validation.test.ts` rebuilds allowed fields; `review.test.ts` sends all planted extra fields through real sockets and checks rows, status and events. Whitelist mutation failed. |
| X2 | Closed. `request-body.test.ts` pins declared/chunked length, total deadline despite arriving bytes, concurrent pre-auth slots and their release; `review.test.ts` verifies oversized HTTP refusal before authentication. All four boundary mutations failed. |
| X3 | Closed. `validation.test.ts` and `review.test.ts` pin the 2,000-entry ceiling at all three entry points, including zero-byte files and refusal before source access; three ceiling mutations failed. Single pre-byte reconciliation and bounded checkpoint/revalidation work are covered under 7. |
| X4 | Closed. `review.test.ts` asserts exactly one retrying event per parked file or receipt attempt, with durable state/retryAt, including list output. The consumer's coarse timer remains adapter work. |
| N1 | Closed. `review.test.ts` accepts a verified receipt after serving expiry; authority/revocation remains enforced by `security.test.ts`. |
| N2 | Closed. `review.test.ts` exceeds the refusal budget with changed sources and still fetches the manifest; authority refusals remain charged in `security.test.ts`. |
| N5 | Closed by the documented contract choice: retain the coalesced settling promise, never await it on boot or interactive paths. Promise identity is tested under 5. |
| N9 | Closed. `validation.test.ts` rejects line/paragraph separators and lone surrogates; the Unicode mutation failed. |
| N10 | Closed. First file serving emits fetching; `maintenance.test.ts` pins outbound expiry settlement. |
| N12 | Closed. `review.test.ts` injects a persistence failure while a sibling publishes and proves storage/partials remain until every worker settles; the all-workers mutation failed. |
| N13 | Closed. `review.test.ts` rejects an asynchronous observer and still completes the transfer without an unhandled rejection. |

Limits of this evidence: the performance sample is one real socket workload on a shared machine, not a production throughput guarantee. The tests do not prove the consumer's deployment, chat reconciliation or timer wiring. No item above depends on those integrations for its component-level closure.
