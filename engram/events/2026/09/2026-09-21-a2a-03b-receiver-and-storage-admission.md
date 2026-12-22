> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 03 chunk B: the receiving half, and the storage policy that was only ever documentation

Lane `{03b}`, 2026-09-21. Three increments on `lane/a2a-03b`: `700b42028` (the transport's file reference), `ac27f0e35` (storage admission and the connection transfer cap), `fa8807e7e` (the downloader, dark).

## The storage preflight existed only as a skill, and nothing enforced it

`runtime/assets/skill-data/hosting-storage-safety/SKILL.md` tells an AGENT to work a disk preflight out with `df` before a large download. an internal plan says in so many words not to assume the disk monitor already enforces it, and it was right: `infra/resource-disk.ts` ALERTS on pressure and its safeguard stops agent work at one per cent free, and neither is consulted before a write. `workspaces/mounts.ts`'s `assessWorkspaceMountCapacity` is a cloud-folder-sync rule (95% of available) with no absolute reserve and no accounting for work already promised.

`runtime/src/infra/storage-admission.ts` is that policy as code, with the skill's three margins unchanged: projected free must exceed 2 GiB, one per cent of the filesystem's capacity, and a quarter of the operation's own peak.

**The reuse worth remembering is `sampleDiskMounts` with its fail-open inverted.** The sampler DROPS a target it cannot measure, deliberately, because an unknown mount must not read as a full one on a monitoring dashboard. Admission needs the opposite: unreadable capacity is a refusal. So the sampler is reused for the measurement and a missing sample becomes `capacity_unreadable` at the admission layer. Inverting a fail direction at the consumer, in one place, with the reason written down, is cheaper than a second statfs call site.

**Reservations are what make concurrency safe, and the synchronous tail is the mechanism.** `statfs` reports what is on disk NOW, so two admissions that each measure before either writes both pass and together overfill the volume. An admission reserves its peak; later ones subtract what is outstanding. Everything asynchronous happens BEFORE the decision, and the decision and the reserve are one synchronous step, which is what stops two callers interleaving between them. A test that only drives the two admissions sequentially would pass against code that reserved before measuring; the case that constrains it runs both under `Promise.all`.

Demands group **by device id**, not by path, so a partial download and its published copy on one filesystem ADD rather than each measuring the whole. In process only: after a restart there are no live transfers, so an empty table is the correct state and a durable reservation would outlive the work it stood for.

## A refusal detail travels further than the caller thinks

Found while auditing for log hygiene, and it is the more general lesson. `storage-admission`'s refusal details named local filesystem paths. That detail becomes the A2A transfer's `storage_refused` reason, which `docs/files.md` requires to reach BOTH chats -- so a path under a person's home directory would have crossed to another instance, which the same document forbids ("not private filesystem paths or unrelated storage details").

`StorageDemand.label` now carries a caller-supplied name and the path never enters a detail. The pins assert the ABSENCE of the temp root rather than one expected sentence, so a reworded detail that reintroduced the path still fails.

**The general rule: before a `detail` string can reach a chat, a peer or a log, read what is in it.** A reason that is fine in an operator's journal is not automatically fine on a wire.

## The `bytes` trap on the A2A wire

A2A's inline file case is spelled `bytes` and holds base64 CONTENT. Player One needs a byte LENGTH beside a uri. A field of that name next to a uri produces a part a general A2A client tries to base64-decode a number out of.

The fix is a NAME, not a comment: everything Player One puts on this wire spells the count `length`, and `runtime/src/a2a/wire/file-metadata.ts` owns the bag (`player-one.a2a` -> `{ file: { cv, length, sha256 } }` on the PART's metadata). It is versioned by `A2A_CONTENT_VERSION` rather than by the conversation envelope's version, because a peer gaining a part kind has not changed its chunk contract and one number covering both would force a receiver to refuse conversations because a file header gained a field.

`A2aPublicPart.bytes` remains (it is the projection's, and a LENGTH); `transport/reply-stream.ts` already drops it rather than mapping it into SDK `content`, so there is one conversion point rather than a live hazard.

## Capability by declaration, not by inference

`A2aTransport.carriesFiles?: true`, absent means NO, checked once at the send site. A transport is a handful of lines in a test as often as it is the SDK-backed one, and a double written for a conversation case has no reason to know a file part now exists -- so reading its silence as "yes" is how an attachment gets dropped by code that was simply written earlier than the feature. Putting the check inside a transport would mean writing it again in every implementation, which is the same as not having it.

## Downloading: the rules that are worth the code

- **Always a range, even from zero.** One rule then covers every attempt: the route answers a range with 206 or refuses, so a 200 means the far end is not this route, and appending a whole body to a partial is the corruption `files.md` forbids.
- **The partial is named for the share id AND the digest.** That is the whole resume story: changed content has a different digest, so it names a different partial, and no arrangement of restarts can complete one version's prefix with another's tail. The file's own length is the progress, so there is no second record to keep in step.
- **Re-hash the whole file rather than carrying hash state.** A resume has no state for a prefix another process wrote, and one pass is ~4.4 s at the 1 GB ceiling.
- **`accept-encoding: identity` on both requests.** undici decompresses transparently, so a gzipped answer reports the COMPRESSED size in `content-length` and a length comparison would refuse a file that was never wrong; and an RFC 9110 range is over the selected representation, so a compressed one makes `bytes=N-` an offset into a stream this instance never stored.
- **The content-grant id is a capability and never reaches a log line.** A content URL carries it in the path. Twelve hex characters of its digest correlate two log lines about one transfer and hand nobody anything.

## The per-share cap bounded a share and bounded the instance not at all

`A2A_CONTENT_MAX_CONCURRENT_PER_GRANT` caps two transfers per SHARE, so a peer holding N shares runs 2N. `A2A_GRANT_BUDGET.concurrentFileTransfers` is keyed on the CONNECTION grant, which is what a human approved. It is its OWN counter and not `concurrentStreams`: a download's cost is a descriptor and a buffer, a stream slot is measured against transcript-tail reads and model turns, and one counter would let a peer's files starve its own conversation. There is an explicit inversion case asserting that filling either leaves the other untouched in both directions.

A HEAD is not charged, because a receiver admits storage from a HEAD before it commits and charging one would make the probe the thing that exhausts the cap.

## Harness and tooling traps this lane paid for

- **`npx vitest list --changed <sha>` is not a cheap probe.** On a diff touching a hub module (`transport/types.ts`) it ran 24 minutes with no output while holding a runner slot. Its `0` through `wc -l` after the producer was killed is a VOID result, not a measurement -- the "empty result read as a zero" shape.
- **Killing a `heavy.sh` run by the pid its board shows did not kill the run** (before the wrapper was changed to `exec` and trap TERM/INT/HUP). The inner command ran under `setsid`: the wrapper died and the real work carried on in its own process group, still holding the slot's flock and still writing the log. The real holder is found by fd -- the process whose `/proc/<pid>/fd/*` points at `bin/.slots/slotN.lock`.
- **An orphan is identified by `/proc/<pid>/cwd`, never by a pattern**, and `ps ... | grep "<my own command string>"` matches the polling command itself.
- **`git commit -- <paths>` eats a trailing `-F -`.** The pathspec swallows it and the commit does not happen; `git log -1` then shows somebody else's HEAD. Put `-F <file>` before the `--`, and check the STATE (`git show --name-status`) rather than the operation.
- **A mechanical split of a module by line ranges will cut a brace.** `awk` net-brace count plus `npx esbuild <file>` (no `--loader`, which only applies to stdin) catches it for nothing instead of for a ladder run.

## What is NOT proved

The downloader's DECISION layer is pinned (`files/download-reference.test.ts`). The transfer itself has no real-collaborator test yet. The fixture it needs: `a2a/files/content-route.test-helpers.ts` gains an OUTGOING grant whose publication's `cardUrl` is the harness origin, and `downloadA2aSharedFile` is called with `loadIdentity: () => ({ ok: true, identity: peerKeys })` -- that injection exists because one process shares one database and the instance's own key is correctly refused `self_peer` by the route.

## Current retrieval

- an internal note
