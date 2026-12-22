> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Instance transfer: terminal local signed-fetch refusals

The instance-transfer consumer can import `TransferFetchRefusal` from `runtime/src/instance-transfer/index.ts` and throw `new TransferFetchRefusal(token)` from its `signedFetch` port. This closes item 9 in an internal plan: local policy refusals previously required a fabricated HTTP 403 response, or an ordinary throw would spend the retry budget.

The explicit class is terminal even when its token normally describes a retryable failure. During manifest fetch it fails the set; during a file fetch it fails that entry while eligible siblings finish; during receipt posting it stops receipt retries without changing verified file outcomes or claiming sender confirmation. The decision persists through restart. Ordinary transport throws remain retryable and their message text is never exposed. Runtime values outside the refusal vocabulary are sanitised to `unavailable`.

The regression test is `runtime/src/instance-transfer/fetch-refusal.test.ts`: real peer sockets and databases around a local port refusal, no outgoing request for the refused operation, no retry after restart, sibling completion, staging cleanup and reservation release. Independent mutations removed manifest, file and receipt terminal handling; each produced assertion failures, and the restored tests passed. The focused run also included `review.test.ts`, `security.test.ts`, `receipt.test.ts` and `plugin-graph-budget.test.ts` (44 tests). Typecheck, scoped type-aware lint and the path/header guards accompany the change.

The component [README](../../../../runtime/src/instance-transfer/README.md) now has an item-by-item closure ledger for 1–9, X1–X4 and the seven N decisions, naming tests and evidence limits. It retains the measured real 300-file before/after performance results and the explicit choice that consumers must start the coalesced `touch()` promise in the background on boot/interactive paths. No A2A adapter was changed; consumer adoption belongs to that lane.

## Curation follow-up

No concept or skill corrections were made. The obvious related records are the original component plan, coordinator follow-ups and component README linked above.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

## Current retrieval

- an internal note
