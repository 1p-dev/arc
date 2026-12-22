# A timing pin that asked the runner to be slow (v0.3.195 tag battery)

2026-09-06, lane `fix-transcript-warm-test-timing`.

## What happened

The v0.3.195 tag battery went red on exactly one test out of 323 files in the
`runtime-gateway` job (GitHub run 34025955982, job 101466872962):

```
FAIL src/gateway/transcript-warm.test.ts > warmTranscriptForSynchronousRead
     > reads the whole file without blocking the event loop
AssertionError: expected 2 to be greater than 3
```

The line was `expect(probe.ticks()).toBeGreaterThan(3)`. The test warmed a 24 MB
transcript eight times through `warmTranscriptForSynchronousRead` while a 10 ms
`setInterval` counted ticks, and demanded more than three of them.

Nothing was wrong with the code. The hosted runner finished the eight passes
inside two ticks, so the pin failed for the machine being fast.

## The shape of the mistake

A tick COUNT is a proxy for the property, not the property. "The warm does not
block the loop" is a statement about the LONGEST gap between ticks; counting
ticks instead measures how long the work took, and therefore how quick the
runner's storage is. The pin had two environment dependencies where the property
has none:

- it needed the work to be slow enough to observe (this is what broke), and
- the paired control needed one synchronous read to be slow enough to block
  (`expect(syncWorst).toBeGreaterThan(30)`), which on a warm page cache it is
  not: a single `readFileSync` of the 24 MB fixture measures 11-23 ms on the dev
  box, and 25-36 ms under sixteen CPU hogs.

The same file carried an honest, machine-independent control already (the byte
count read back through `readFileSync`) and it still proved only that the
FIXTURE had bytes in it, never that the warm had read them.

## The fix

Both arms now run for a fixed WALL-CLOCK window (250 ms) instead of a fixed
number of passes, and the assertions are on the worst gap, not the tick count:

- asynchronous arm: warm the file repeatedly for the window; the longest loop
  gap must stay under 50 ms.
- synchronous control: read the same file with `fs.readFileSync` repeatedly for
  the same window. Nothing awaits inside it, so the window IS one macrotask and
  the worst gap is the whole 250 ms on any machine, however fast its storage.
- a separate, clock-free pin that the warm really reads: `fs.promises.open` is
  wrapped for one case so the handle's own `bytesRead` is counted, and the sum
  must equal the file size, in more than one read.

A fast box now does more passes rather than fewer ticks, and none of the
assertions move. Twenty runs under eight CPU hogs: 20/20 green, worst
asynchronous gap 2-17 ms against the 50 ms bound, synchronous control 251-275 ms.
RED was proved by swapping `fs.readFileSync` into the module (worst gap 244 ms,
bytes counted 0); GREEN with it restored.

## The rule worth keeping

When pinning "X does not block the event loop", assert the longest gap between
probe ticks against a bound, and set the measurement window with the clock. A
tick count, a pass count or a byte count makes the runner's disk and CPU part of
the assertion. The sibling pins that survived this battery are the ones anchored
on a fixed duration: `player-one-db/write-slot.test.ts` and
`config/sessions/sessions-db-write-slot.test.ts` count ticks only against a lock
holder held for a known number of milliseconds, and
`gateway/system-entry-append-block.test.ts` asserts `worst() < 50`.

## Also checked, and not a defect

The same job's Install step printed:

```
postinstall: patch-pi-ai: empty builtin catalogue v2 (upgrade): patterns not found
```

That is the expected no-op. `runtime/scripts/patch-pi-ai-oauth-urls.mjs` carries
two alternatives under one group (`builtin-catalogue`) and one sentinel: the
`(upgrade)` entry matches a tree already carrying the retired v1 property-only
patch, the `(fresh)` entry matches a pristine `dist/providers/all.js`. Whichever
matches applies and the other logs `patterns not found` harmlessly; the group
fails the install only when NEITHER lands. The same job log's next lines are
`empty builtin catalogue v2 (fresh): applied` and `all 10 patches verified`, and
postinstall exited 0. pi-ai is pinned at 0.82.0, whose dist has never carried the
v1 shape.
