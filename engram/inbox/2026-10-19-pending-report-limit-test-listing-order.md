# tests-unit 3/4: the pending-work report-limit test's bound was wrong, not the code; the bound depended on the order the file system lists the inbox (2026-10-19)

Lane `lane/pending-cap`. Battery run 39231180226, job 118022140861 (tests-unit 3/4, main 09a7f917e9, `TMPDIR=/runner/tmp` on the battery runners' ZFS `ci` dataset) failed `platform-tests/unit/memory-systems-pending-work.test.ts` > "what an agent can make its Memory Space cost the gateway (#13)" > "counts a run's admitted inbox entries as pending past the report limit until they are handled" with `AssertionError: expected 10351 to be less than or equal to 10350` at line 683, `expect(nothingHandled.length).toBeLessThanOrEqual(PENDING_ENTRIES_MAX + leftOut.length)`. The same test had passed in earlier battery runs.

## Cause

The code is right; the test's bound assumed something the code never promised.

`pendingEntryLimit` (`runtime/src/knowledge/memory-space-directory-listing.ts`) reports every entry a check meets until `PENDING_ENTRIES_MAX` (10,000) are reported, then only an admitted entry not met before (`admits` deletes the key from the unmet set before deciding, `count` runs once per reported entry, `more` stops the walk once the limit is reached and no admitted entry is unmet). So a check made for a run reports the first 10,000 entries in the order the file system lists the directory, plus every admitted entry listed after them, each once.

The test filled the inbox with `f0.md`..`f10349.md`, took a plain check's report (the first 10,000 listed), and admitted the run for the first 50 of that report in sorted key order plus the 350 left out. It then created 40 `arrived*.md` files and checked again. On a hash-ordered directory (ZFS, ext4) most of the arrivals are listed ahead of the old cut-off, so the last reported entries of the first check (as many as arrivals landed ahead) move past the limit. Any of those that happened to be among the 50 admitted ones is then reported on top of the limit as well, as it must be: it is admitted and still pending. The report is then `10,000 + 350 + x`, where `x` is how many of the 50 were moved past the limit, and the bound `PENDING_ENTRIES_MAX + leftOut.length` allowed only `x = 0`.

The runners' ZFS lists a directory in an order hashed with a per-directory salt (OpenZFS ZAP), so every run's fresh test directory lists in a new order and `x` varies from run to run. That is why the failure was intermittent. Not verified on the runner itself: the ZFS salt is from OpenZFS's design, and the runner's storage from an internal note.

## Evidence

- Monte Carlo of the old scenario under a uniformly random listing order (2,000 trials): 344 failures (17.2%); overshoot histogram 0: 1,656, 1: 320, 2: 22, 3: 2. An overshoot of 1 is by far the most common failure, matching the observed 10,351.
- The real code on the dev box's ext4 (a throwaway vitest file, the old scenario under 12 file-name prefixes, since ext4's order is fixed for given names): prefixes `g` and `r` reported 10,351, each with exactly one of the 50 admitted reported entries moved past the limit; the other ten reported 10,350. In all 12 cases there were no duplicate keys, 39 or 40 arrivals were listed ahead of the cut-off, and the report equalled the first 10,000 entries listed plus the admitted entries.
- Ruled out in the code: a double count of an admitted key (one listing yields each name once, and `admits` removes the key from the unmet set on first meeting); the readdir batch boundary (`listDirectoryEntries` yields entries one at a time whatever `bufferSize` is, and the walk can stop mid-batch); a stray file (the inbox holds only the test's files, all of which `isPendingInboxChild` accepts); an entry counted both in the plain report and as admitted (one key, one push, one `count`).

## Fix

Test only, no runtime change. The test now derives its expectations from the listing (`listedInOrder`, `fs.opendirSync` on the same directory, which is the order the code meets the entries): the plain check must report exactly the first 10,000 listed; the run is admitted for every other one of the last 100 reported entries plus the 350 left out, so on a hash-ordered directory the arrivals move admitted and non-admitted entries past the limit on every run; and the second check must report exactly the first 10,000 now listed plus the admitted entries, each once, and nothing else.

Verification: with the new admitted entries, the old bound would be exceeded by 20 on every prefix tried (f, g, h, k), while the new assertions pass. Two mutations of `pendingEntryLimit` fail the new test: `reported <= PENDING_ENTRIES_MAX` (one non-admitted entry past the limit, reported as `expected [ 'inbox:f4015.md' ] to deeply equal []`) and `|| unmet.size > 0` (every entry past the limit while an admitted one is unmet, 20 extras). The whole file passes (40 tests).

The zone variant of the test ("counts a run's admitted zone files as pending past the report limit until they are filed or gone") creates no arrivals and asserts no length bound, so it has no such dependency and was left alone.

## Curation follow-up

- Quick correction made: a bullet under "Numbers are derived, never carried" in `dev-skills/testing-discipline/SKILL.md` on deriving listing-dependent expectations from `opendirSync`, and on ZFS, ext4 and tmpfs listing orders.
- Related: an internal note, an internal note (the final gate that introduced the admitted-entries rule and this test), an internal note (runner storage on ZFS).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
