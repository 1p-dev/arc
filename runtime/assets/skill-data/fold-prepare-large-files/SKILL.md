---
name: fold-prepare-large-files
parent: fold-api
description: "Turn files Fold could not index into files it can: split an oversize export into one file per document, exclude a raw dump, or send it chunked with the cost shown first. Load when fold_status reports unindexed files, when the operator says 'prepare them', when a search finds nothing that should be there, or before adding a large export, transcript archive or data dump to an indexed folder."
metadata:
  player-one:
    emoji: "✂️"
tier: deferred
tags: [fold, indexing, large-files, exports, chunking, skipped, unindexed]
disable-model-invocation: true
---

# Preparing files Fold could not index

Fold indexes what it can chunk and summarise. Anything else it leaves out, and until it reports the file the only symptom is a search that finds nothing. Preparing those files is the agent's job and the operator's, before Fold, not Fold's.

## What Fold will not take

- **Over 2,000,000 bytes.** The indexer refuses the file whole. There is no partial index of a big file.
- **Binary content**, and files too small to produce a chunk. Both are fine; leave them.
- **A file that failed mid-pass.** A summariser or embedding call that failed leaves the file unindexed until it changes or is retried. It stays that way silently.

## Find out which files

`fold_status` carries an `unindexed` block per index: the counts, the reason for each file, and the file list where the server can produce one. Its `summary` is the sentence to repeat to the operator.

Two facts change what you do next:

- `source: "health_report"` means Fold listed the files. Work from that list.
- `source: "stats_status"` means this Fold cannot list them yet, only count them. The `unaccounted` number is how many files Fold's own globs match that have no memory row and no recorded skip. Find them yourself: list the indexed folder, and treat anything over 2 MB as the first suspect.

## The three moves

**Split it.** The right answer for an export that is really many documents in one file: a ChatGPT or Claude JSON export, a WhatsApp `_chat.txt`, a CSV of records. Write one file per conversation, thread or record into a sibling folder inside the indexed root, with a name a person would search for and a readable format (Markdown for prose, one heading per document). Leave the original where it is and exclude it, so nothing is lost and nothing is indexed twice. This is also what makes the corpus searchable rather than merely indexed: raw chat exports crowd out curated analysis files in results, which is a property of the corpus that splitting fixes and no amount of reindexing does.

**Exclude it.** For a raw dump, a database export, a vendored tree, a log: nothing in it is worth a summary. Add a pattern to the project's `exclude` list rather than deleting the file. The `fold-api-projects` skill owns that change.

**Send it chunked.** Only when the content genuinely is one document that must be searchable whole, and splitting would destroy its meaning. Say the cost first and wait for a yes.

## The cost sentence

Every chunk is one summariser call against the tenant's own model. Fold chunks prose and data into sections of roughly 4,000 to 16,000 characters, and falls back to 400 lines a chunk where it cannot find structure. So:

> "This is at least N chunks, so at least N summariser calls on your own model."

Work N out from the file's size before you offer the option, and give the operator the number rather than the word "large". A number worked out from bytes is a FLOOR and Fold documents it as one: structure, retries and a fallback to 400-line chunks all push the real count up, never down. Say "at least", every time. A tenant paid 13 million tokens on one project in a single unannounced pass on 2026-09-09; a floor in advance is what stops that being a surprise, and a floor quoted as a total is how a surprise gets blessed.

## After you have changed the files

New and changed files under an indexed root are picked up on their own. To ask Fold to have another go at named files, use the Retry control on the Memories page or the Project Knowledge panel, or the `fold.runtime.retry_unindexed` method with the paths. It queues a job over exactly those files. Without paths it reindexes the project incrementally, which skips every unchanged file and is cheap.

Never reach for a force reindex to fix some unindexed files. Force re-summarises every file in the project and its cost scales with the whole index.

Counts do not move the moment a retry is accepted; the runtime rechecks each index every fifteen minutes. Say that instead of watching for a number that is not due yet.

## Paths

Fold and the runtime see the same folder at different paths: one workspace is `/data/workspaces/bay` to Fold and `/home/node/.1p/workspaces/bay` to the runtime. Use the path Fold reports when talking to Fold, and the runtime's own path when reading or writing the files. Never assemble either by hand from a home directory.
