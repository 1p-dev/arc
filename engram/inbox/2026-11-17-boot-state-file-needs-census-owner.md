---
date: 2026-11-17
kind: gotcha
tags: [boot-matrix, census, backup, state-files, release-battery, call-answers-upgrade]
topic: A state file the runtime writes at boot needs a census owner and a fresh-tree row in the same commit, or the boot matrix fails the release battery
---

# A new boot-time state file needs its census owner in the same commit

The v4.0.35 release battery's one red job was `boot_matrix`. All four shapes booted three times each and passed every health, no-op and settled check. The one failing check was `tenant-fresh.census.fresh-tree`: `/data/state/call-answers-upgrade.json`, written by the call-answers upgrade boot job (621d1a8229), was in no census entry. The same failure hit 4.0.29 for `new-models-notice.json` and `routable-keys-notice.json` (72da887c73). This one is fixed in 8cfc2c3e4c and ships in 4.0.36; 4.0.35 stays as tagged.

- **What to add, in the commit that adds the writer:** a `pathOwner(...)` row in `runtime/src/backup/census.ts` and the name in `runtime/src/backup/census-fresh-tree.json` (`state` list, alphabetical). Both files, one commit. `census.test.ts` only checks that each name already in the JSON has an owner, so it passes without them.
- **Why only the boot matrix catches it:** the fresh-tree check reads the real tree of a booted container. No unit lane boots one.
- **Which owner:** a record of what this instance's own boot job did (done flag, notices already rung) is `keepTarget`. A full restore writes no file whose owner is not `instance` (`restore-census.ts`, `resolveRestorableFile`), so a restored copy can never replace the target's record and stop its job. Left unowned, the file is only listed as "left behind" in the backup preview (`bundle.unclassified`): no crash, no blocker, nothing carried.
- **Where to read a red boot matrix when the run is still going:** `gh run view --log` refuses until the whole run finishes. Download the `battery-log-boot-matrix` artifact instead (`gh run download <run> -n battery-log-boot-matrix`): `battery-logs/boot-matrix.log` holds the verdict table and `.local/boot-matrix/<stamp>-<sha>/` holds each shape's boot logs and snapshots. The row file's "N failing checks" counts both the check line and its shape summary line, so it reads one higher than the log's own "1 failing".

Open question, not decided here: a restore of a backup from a source older than 4.0.35 brings in the pre-upgrade `routing.db` and per-agent voice settings, and the target's own `done` record means the call-answers upgrade does not run over them. The routable-keys notice has the same shape. It is a restore-design question, not a census one.
