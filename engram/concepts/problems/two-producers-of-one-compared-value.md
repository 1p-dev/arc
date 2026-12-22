---
created: 2026-08-21
updated: 2026-08-21
---
# Two producers of one compared value, and a defect whose only symptom was effort

Issue #522. Fixed in `7a544a7c6`. Found while chasing the residual after an internal note shipped, because the tenant missed a pre-registered prediction.

## What it was

The session catalog (`GET /sessions/catalog`) and the session history page (`GET /sessions/<key>/history`) each produce a `rev` for the same session, and the search indexer **compares the two for equality** to decide whether a session can be skipped. They were computed by different code and disagreed in two ways.

**A session with no transcript.** The history page returned the bare string `"missing"`; the catalog returned `` `missing:${sessionId}` ``. Measured: 1,210 of 6,319 stored cursors hold the literal `"missing"`, and none hold the catalog's form.

**A stored header whose lineage is null.** `getIndexHeadersBySessionIds` did `if (!row.lineage) continue`, so the catalog got no header and fell back to `statDerivedHistoryRev`, whose seventh field is hard-coded `""` where `historyRev` carries `prefixDigest`. Measured: 5,116 stored revs carry a digest tail and zero carry an empty tail, so the catalog could only ever serve a form that could not match.

Those sessions re-read their entire history on every hourly pass, indefinitely. `processed_count` sat at about 21,550 with `upserted=0` on every pass, constant either side of #518.

## The fix

One owner. `missingHistoryRev(sessionId)` is exported from `chat-history-index.ts`, which already owned `historyRev`, and called by both endpoints. The null-lineage `continue` is gone; the catalog reports `lineage: null` explicitly, which is what it already served downstream.

## Why it survived every check we had

**Both sides were individually correct.** `"missing"` is a defensible revision for a session with no transcript. So is `missing:<sessionId>`. No reviewer reading either file would flag it.

**The wire contract was satisfied throughout.** The shared session-reader contract pins each response's **shape**, and both were shapely: `checkShape` compares JSON types rather than values. The contract that exists precisely to stop these two services drifting could not see this drift, because the drift was in a value, not a shape.

**Nothing errored and nothing was wrong.** No exception, no alert, no failed run, no incorrect search result. Every pass completed with `status=done` and `error_count=0`. The index was correct the whole time.

**A defect that manifests solely as effort has no natural discoverer.** Errors get reported. Wrong answers get noticed. Work that is merely unnecessary produces a healthy-looking system doing its job, and it will outlive everyone who could have found it.

## How it was found

Not by looking for it. #518's fix cut the tenant's reconcile by 63.5 per cent, which on its own is an unambiguous success. It was found because a **pre-registered prediction** (2m38s to 3m30s, written down before the roll with its failure conditions) was missed, and the peer scoring it held the criteria as written instead of reporting the win and closing.

**Fix in advance whatever you can, so that afterwards there is less left to be tempted by.** Had the prediction been "should improve substantially", 7m24s satisfies it and nobody looks further.

## Method notes

- **Compare producers against each other, not each against its own fixture.** Two suites can both be green while the two services they describe disagree. **A contract that pins shape needs at least one assertion that pins agreement.**
- **Test the divergence by constructing it.** dev-host cannot demonstrate this defect, because its revisions happen to agree, so a live check there returns a false pass. The regression test seeds a session with no transcript and a header with a null lineage rather than waiting for a box to exhibit them.
- **A guard can be right about its field and wrong about its consequence.** `if (!row.lineage) continue` correctly identified a header with no lineage. Dropping the whole header did not withhold a revision; it silently routed the caller to a different revision implementation. **When rejecting a record, check what the caller does instead.**
- **A pre-registered metric must be entitled to move.** The follow-up prediction that `processed` would fall was wrong: the counter aggregates every scope and is dominated by 20,169 workspace_file documents #522 never touched. The fix's effect was proven by arithmetic instead: a pass 14.6s above the pacing floor cannot contain 20,407 history round trips at about 190ms each. **Check what a counter aggregates before predicting it, and remember a count is not a cost.**

## Related

- an internal note
- [A check that answers about a subset](checks-that-answer-about-a-subset.md)
