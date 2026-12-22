> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The battery's boot matrix: a skip is NO RESULT and fails the job; boots at one CPU by default (#857)

Lane `{bm}` for `{a80}`, 2026-09-25. Branch `lane/boot-matrix-857`, built on `lane/boot-blocks-824`, whose `9737b2231` fixed the cause: the preflight ran `docker manifest inspect` on the pinned `node:24-bookworm@sha256:...`, the CLI fetches such a reference by its tag and verifies it against the digest, and the tag had moved on; the preflight now inspects the digest alone. Its boot_matrix runs rehearsed for real (36133115744, 36134990440, 36138797917).

The other half, here: from 2026-09-03 to 2026-09-25 every battery's `boot_matrix` job skipped itself in 1 to 7 minutes and concluded SUCCESS, because the skip branch wrote exit 0 and the summary counted it clean.

- `.github/workflows/battery.yml`: a skip writes the row `boot-matrix - === boot-matrix SKIPPED (<reason>) === RESULT: NO RESULT skipped` and `rc=skipped`, so the job's last step (`Fail the job when the boot matrix failed or did not run`) fails it with an `::error::` naming the skip. A new `boot_matrix` input value, `force-skip`, makes the preflight report a skip on purpose, so the red path can be proved on demand.
- `scripts/ci/battery-summary.sh`: a row with status `skipped` is **NO RESULT** whatever exit it carries (older rows wrote 0), fails the battery, and the RESULT line says `NO RESULT -- boot-matrix did not run`.
- `scripts/boot-matrix/run.sh`: `--cpus` defaults to 1 (operator decision 2026-09-25), a tenant's limit; `--cpus none`, `0` or an empty `BOOT_MATRIX_CPUS` lifts it.
- Tests: `platform-tests/unit/ci-battery-workflow.test.ts` runs the shipped step text (the skip branch, the force-skip preflight) and the real summariser on old and new skip rows.

## The first real four-shape rehearsal since 2026-09-03 found a harness fault

Run 36141681623 (normal, cpus=1) rehearsed all four shapes and went red, as it should: `tenant171` and `tenant-fresh` passed, `fresh` and `baremetal` failed every boot within ~6 s on `EACCES: permission denied, mkdir '/home/node/.1p'`. Those two shapes boot as `node` (uid 1000) straight from the unit entry with the fixture mounted at `/home/node`, and the fixture was built by the runner's user (uid 1001 on a hosted runner), so node could not write its own home. The dev box never showed it (its user is uid 1000), and the #824 runs rehearsed only the two tenant shapes. `scripts/boot-matrix/run.sh` now gives those two fixtures to node (`give_fixture_to_node`, a root `chown -R node:node` in the image) before the first probe, as a real host's home belongs to its service user; `reclaim_fixture` hands it back afterwards as before. The tenant shapes need nothing: start.sh runs as root and takes ownership itself.

## Current retrieval

- an internal note
- an internal note
