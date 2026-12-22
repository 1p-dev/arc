---
date: 2026-11-17
kind: build
tags: [memory-providers, copy-to-fold, migration, migrate-to-fold, copyOut, copyIn, secret-mask, resume, sha256, memory-card]
topic: Copying a Memory Space's files to Fold: the files only, on the operator's card, resumable
---

# Copy to Fold (2026-11-17)

Plan section 07 "Migrating a space to Fold", decision 13, task `memory-providers-copy-a-space-to-fold`. Commits: 97337970d9 and review fixes 2ed3fb026d.

- Generic `memory-providers/copy.ts`: `instanceSpaceProvider().copyOut` reads, the account's provider's `copyIn` writes. `planCopy` → read, mask (`agents/tool-result-mask/secrets.js` `maskableSecrets`, asked twice so the Vault's list is built rather than the environment's fallback, then `vault/exact-scrub.js`), describe (title/purpose from the masked README), plan. `startCopy` (from the card's Allow; one copy of a space at a time) runs `runCopy` in the background: make a space unless `target`, `present` (Fold `GET /v1/spaces/{id}/files` on the QUERY part, SHA-256 per file, every file without paging) to skip what is there, `write` each (`PUT /files/{path}` `{ text }` on the control part; `unsupported-type`, `too-large`, `line-too-long`, `holds-credential`, `name-taken`, `bad-request` are listed as refused and the copy goes on), count received after, then `connectMigratedSpace` (Use and update, else Use) with `yes: "migrated"`. Progress is in memory only (`copy_status`); resume = ask again with `target` = the space made.
- Fold Community's `fold-community/copy-out.ts`: the space folder checked with the backup's `memoryWorkspace` (registered workspace, physically within), walk in name order, no link followed, `includeMemoryFile` and the backup's `isSecretPath` (credential-named files stay), 1 MiB per file, strict UTF-8, 5000 files.
- Fold's `fold-cloud/copy-in.ts` `planFoldCopy`, following Fold's migration guidance: drop a leading `memory/`; `inbox`, `concepts`, `events`, `unclassified`, `engram` Markdown → `inbox/<name>` (a clash or a guidance name takes its folders' names, then a number); everything else → `reference/<path>`; SUMMARY.md + READ.md → overview, WRITE.md → saving (minus "new engram space, not slept yet"), README.md → title/purpose; RECALL.md, NOTES.md, `system/`, `.organized.json` left with why. `POST /v1/spaces` takes `organization` (an id): the copy uses the organisation of a space listed `via: owner` (the wire now keeps `organizationId`).
- Not done: link rewriting to wikilinks, SLEEP.md drafting, sleep settings, uploads of PDF/Word originals (the skill names them; judgement work for an agent or a later step).
