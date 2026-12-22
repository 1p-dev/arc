# judge.fanout-loop: the per-slice CPU limit is a backstop, not the burst check

**Date:** 16 Dec 2026
**Scope:** `runtime/src/search/hydrate/judge.fanout-loop.test.ts`, `runtime/src/search/hydrate/judge.runtime.ts`

## Symptom

`maxSliceCpuMs` tripped at 218.9 ms against its 200 ms limit in a whole-tree gate. The same file passed alone at the same sha, and nothing under `search/hydrate` had changed.

## Cause

The limit sat at the code's own normal cost. The heaviest slice is the first turn, where all four groups run `planJudgeParts` before their first await. Alone on a 6-core dev PC it measured 137-208 ms (208 ms on a cold first run); every later slice is about 14 ms. Thread CPU leaves out time the OS deschedules the thread, but it still counts same-thread GC and JIT work, and both grow under load. So "immune to load" was not true.

## What catches what

Measured by planting each regression in `judge.runtime.ts`:

- No yield between parts (one synchronous burst): the worst slice is about 131 ms, no more than a normal run. Caught by `yields` (0 against at least 5), not by the CPU limit.
- Serial fan-out (each part awaited before the next is sent): worst slice about 175 ms. Caught by `maxInFlight` (4 against 9).
- One 700 ms CPU spin in a dispatch turn: caught by the CPU limit (817 ms against 600).

The CPU limit is now 600 ms, about three times the worst normal value seen. Under six all-core node spin loops the worst slice was 64-121 ms.

## Known gap, not fixed

`maxFetchesInSingleTurn <= nonEmptyGroups` cannot catch one group dispatching all its parts in one turn after yielding up front. The fixture's parts per group are 4, 2, 2 and 1, so the biggest group's burst equals the bound of 4. A plant doing exactly that passed every check.
