> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 03: the receiver's review closed, and a file transfer becomes a row

Lane `{03d}`, 2026-09-21, branch `lane/a2a-03b`. Closes review `03br` (R1 to R12) on the A2A file receiver, and lands chunk C's durable transfer row dark.

## The defect worth remembering above the others

**A recheck that reserved.** `infra/storage-admission.ts` gave a caller a reservation and a `revalidate` to re-measure with; `revalidate` was the admission path called again, so every successful recheck took a SECOND reservation for the same bytes and returned a reservation object the caller had no reason to keep. The downloader's progress tick reads `ok` and drops it. At the 1 GB ceiling that is about 2 GB of phantom promise every two seconds: a transfer refuses itself within minutes and the device reads as full until the process restarts.

The module's own docstring had said the opposite all along. **The fix is structural rather than careful:** deciding and reserving are two functions, a recheck calls only the first, and `revalidate` returns `StorageRecheckResult` -- yes or no, with nothing to hold. There is no reservation on that shape to leak.

**Why nothing caught it.** Every case asserted what the evaluator ANSWERED. None asserted what it REMEMBERED. `storageOutstandingBytes` was exported "for a test" and no test called it, and that is exactly the quadrant a leak lives in. The lesson generalises past this module: when a module keeps a table, assert the table, not only the answers.

## What the review found and how each was closed

- **One transfer per partial.** The partial is opened for APPEND and its length IS the progress, so two callers each reading that length and then writing produce a file longer than the file it claims to be, or the right length with interleaved content. Serialised on the partial's own key with `KeyedAsyncQueue`. **Serialising is free because `writeWorkspaceFileFromLocalPath` answers an IDENTICAL existing target as success rather than as a conflict:** the second caller re-fetches and commits bytes the target already holds, and both callers are told the truth.
- **The partial's name carries the CONNECTION** as well as the share id and the digest. The share id is a string the peer puts in the uri it offers; nothing made it unique across connections, so two approved peers offering one id and one digest named one file in one directory.
- **A peer's display name could create `AGENTS.md`.** The safe-name function is right for a display name and leaves structural names exactly as typed, and the publication called `writeWorkspaceFileFromLocalPath` without asking `structuralPathRefusal`, which every workspace write TOOL asks. Refused now, and refused rather than renamed so the peer learns nothing about the workspace's shape. `SUGGESTIONS.md` is refused in the same breath through `canon/agent-write-only-workspace-files.ts`: it is in no protection list because the agent WRITES it and can never read it back, so peer-authored text there reads to the owner as the agent's own escalation.
- **The destination was resolved with `"use"` and then written.** `"use"` is the READ requirement and inside a registered Memory root it is literally `memoryAccess.read`. `resolveAccessibleRef(..., "manage", relativePath)` is one call that asks for write authority AND hands the structural guard the same resolution the write tools give it.
- **Four refusal details interpolated a raw `fs` error**, and one needed no fault to reach: a zero-length offer skipped the range fetch and arrived at the verification against a partial that had never been created, whose `ENOENT` carried the managed temp path AND the share id in clear. A caught error now contributes at most its leading TOKEN, from a list this module will repeat. **Taking the token rather than the message is safe by construction:** the path-bearing tail of a variant nobody remembers is dropped anyway.
- **Nothing reaped a partial.** The managed temp reaper walks DIRECT CHILDREN of its root and every transfer refreshes `a2a-inbound`'s mtime, so neither the directory nor anything in it was ever a candidate. A TERMINAL refusal destroys its own partial now (the reference is over); a RETRYABLE one keeps it, because those bytes ARE the progress. The hourly maintenance pass sweeps the rest at the share's own TTL -- twelve hours is the point past which a partial cannot be completed against the share it belongs to.

## Three measurements worth keeping

**undici appends an `identity` of its own to any request carrying a `Range`.** So a range GET that also sets `accept-encoding: identity` goes out as `identity, identity`, and the HEAD is the request where our header is load-bearing on its own. Measured with a plain `fetch` against a local server rather than guessed. Pin what a request MEANS, not a spelling half-owned by a library.

**`createWriteStream`'s `flags` option is typed as a string although the implementation takes a number.** Open through `fsp.open(path, flags, mode)` and use `handle.createWriteStream()`: the types stay honest and an `O_NOFOLLOW` failure lands at the open, before a byte is read from the peer, instead of somewhere in a pipeline.

**A cancellation and a deadline both arrive as an `AbortError`** because the outbound guard merges a caller's signal with its own timeout into one controller. Only the caller can tell them apart, by asking whether ITS OWN signal is aborted. Before that, a person's own Stop was reported as the peer being unreachable and invited a retry against an instance that was answering perfectly well.

## The durable transfer row (schema 50)

`a2a_file_transfers`, owned by `runtime/src/a2a/store/file-transfers.ts`. Key `<direction>:<grant>:<share>:<digest>`.

**The direction in the key is not decoration.** One instance can hold both halves of one transfer -- a fixture that stands the sender and the receiver up in one process does, and so would two agents on one instance over a loopback pairing -- so without it the outbound half finds the inbound row and the sender's outcome is reported into the receiver's chat. Found by the store test, not by reading.

**A conditional UPDATE is only half a write.** `startA2aFileTransferAttempt` and `claimA2aFileTransferReceipt` hand back the ROW, not a boolean, and the caller compares what came back with what it asked for. SQLite reports a non-match only in a change count nothing in this feature has ever read.

**`state` is the transfer's and `notified_state` is the chat's.** Collapsing them leaves a transfer that failed and then succeeded unable to say it recovered.

## Two harness traps, both of which look like results

**`${PIPESTATUS[0]}` after a FUNCTION CALL is the function's own status.** A mutation battery that wrapped each run in a helper and read `PIPESTATUS` at the call site reported `rc=0` for nine mutations whose summary lines said `N failed`. The counts are the result; the exit codes were void. What caught it is the rule the round already had: BASELINE and RESTORE print their counts, and a green baseline beside nine green "mutations" cannot both be true. Same family as `pnpm tsgo | tail` making `&&` lie.

**The SQLite write census scans `git ls-files`.** A new store module that has not been `git add`ed reads as "declared as routed through the write slot but no longer reaches it", which looks exactly like a wrong declaration.

**And a migration test's hand-written "previous schema" is a guess about somebody else's DDL.** Build the previous version by running the real migration and removing only what this version adds, then assert both halves of the premise: the rows are there, and the new table is not.

## Current retrieval

- an internal note
