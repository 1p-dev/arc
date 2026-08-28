# Gateway session-reader contract

The search indexer is a separate service that reads chat history over HTTP from the gateway. It mirrors the gateway's wire shape in its own parser, which means the two can drift, and drift here is silent: the gateway keeps serving every internal caller correctly while the indexer throws on real data.

That is not hypothetical. On 2026-08-04 commit `fa9f51ae1` re-sourced compaction reports from native Pi `type:"compaction"` entries and dropped `reportEntryId` from the record. The commit was right that no gateway-side call site changed. The indexer's parser still required the retired field, so every session carrying a report made `readReports` throw, which aborted the whole ~89k-document sweep. Full reindex was unavailable from 2026-08-04 until 2026-08-16 and nothing went red, because both suites tested against their own idea of the payload: the indexer's fixtures still described the old shape, and the gateway's endpoint test asserted a subset with `toMatchObject`, which cannot see a field disappear.

This directory is the fix. `contract.json` is the single description of what the three reader endpoints emit, and both services test against it.

## The files

- **`contract.json`** — for each endpoint: the request form, a `shape` declaration, and a `sample` payload captured from the live gateway.
- **`check-shape.mjs`** — the checker, imported by both test suites so they cannot disagree about what the contract means.
- **Producer test** — `easyclaw/src/gateway/session-reader-contract.test.ts` boots the real gateway, fetches all three endpoints with a real `history.read` key, and checks the live responses against `shape`.
- **Consumer test** — `search-indexer/src/__tests__/gateway-reader-contract.test.ts` replays each `sample` through the indexer's real `createGatewayHistoryReader` client.

The coupling is what gives the guard its teeth. Change the gateway's output and the producer test fails, because `shape` no longer describes reality. The only way to make it pass is to edit `contract.json`, which immediately re-points the consumer test at the new payload and tells you whether the indexer's parser survives it. Neither side can move alone.

## Shape declarations

`shape` maps a path to a descriptor. Paths are `$` for the root, `.key` to descend, and `[]` to enter every element of an array, so `$.reports[].coveredRange` selects the covered range of every report row.

Each descriptor carries `required` keys, optional `optional` keys, and a `mode`:

- **`exact`** — the node may carry no keys beyond those declared. Use it wherever the indexer depends on the full shape: response envelopes, catalog rows, report rows. This is the mode that catches both a removed field and an unannounced new one.
- **`required`** — declared keys must be present and well typed; anything else is ignored. Use it where the producer legitimately evolves, such as transcript item bodies, whose `api`, `provider`, `model` and `usage` fields are none of the indexer's business.

Types are JSON type names (`string`, `number`, `boolean`, `object`, `array`, `null`), plus `integer` and the literals `true`/`false`. Combine with `|`, as in `"lineage": "string|null"`.

Nulls are load-bearing, not noise. A detail-less compaction produces a report row whose every covered-range field is null, and the indexer maps a null `firstTurnNo` to an *absent* key rather than a null one. The contract pins both halves of that so neither side tidies it away.

## Changing the wire

1. Make the gateway change.
2. Run the producer test. It fails and names each path that moved.
3. Update `contract.json`: adjust `shape`, and re-capture `sample` from the live response rather than editing it by hand. A sample that was typed rather than observed is exactly the thing that failed to catch the 2026-08-04 change.
4. Run the consumer test. If the indexer's parser cannot take the new shape, fix the parser, or make the change additive.
5. Ship both together.

Do not relax an `exact` node to `required` to get a green run. That converts the guard back into the subset assertion this directory exists to replace. If a field genuinely became optional, declare it in `optional` and give the consumer test a case with it absent.

## Running them

```
cd easyclaw && pnpm test -- src/gateway/session-reader-contract.test.ts
cd search-indexer && npm run test:contract
```

## Where this lives, and why

The contract sits inside `services/search-indexer/` rather than at the repo root because it is consumer-driven and because the search-indexer image builds with this package directory as its Docker context. Keeping it here means the image can run the consumer test as a build gate (`npm run test:contract`, wired into the Dockerfile) without widening the build context to the whole repository. The gateway's test reaches in by relative path; the easyclaw image never needs the contract, since `easyclaw/**/*.test.ts` is dockerignored.

That build gate is deliberately one file. It replays recorded payloads through the real client, needs no network, database or gateway, and takes about a second. Resist adding the rest of the suite to it: it is a smoke check on the wire contract, and a slow gate is one people delete.

## What this does not cover

The contract describes the reader's HTTP surface only: `/sessions/catalog`, `/sessions/:sessionKey/history` and `/sessions/:sessionKey/reports`. The `history.read` credential itself, the RPC surfaces (`chat.history.page`, `chat.reports.list`) and the indexer's own admin API are all out of scope and keep their existing tests.

It also fixes the shape, not the semantics. It cannot tell you that `rev` changed meaning, that ordering flipped, or that a field kept its type and changed its units. Those still need a test that understands the behaviour.
