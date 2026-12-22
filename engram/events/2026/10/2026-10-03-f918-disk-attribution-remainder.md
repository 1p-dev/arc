> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Disk attribution states what it did not measure (#918): lane {f918} for {a80}

Date: 2026-10-03. Branch `lane/f918`, cut from `origin/lane/rc-286` (`650964f18`), for v0.3.286. Fix commit `918ca6668`.

## The defect

The disk attribution walk is bounded on purpose (`DEFAULT_ATTRIBUTION_ENTRY_BUDGET` 150,000 entries and `DEFAULT_ATTRIBUTION_TIME_BUDGET_MS` 15 s in `runtime/src/infra/resource-disk.ts`), so its rows measure part of the disk. `oc_resource_status` showed the rows as if complete, never stated the remainder, and its disk recommendation named `attribution[0]` as "Largest consumer" even when that row was 1 MiB or cut short. Reports: `<gateway-host>` (21 GB used, rows totalling 13 GB, 8.5 GB unreported) and a support ticket on v0.3.255 (8,780 of 9,979 MiB used, a 1 MiB browser row named the largest consumer). The Resources page already did it right (`diskMountBreakdowns` in `ui/src/monitors/system-resources.ts`). The walk itself was not changed.

## The rule now

- One owner: `diskMountAttribution` and `diskAttributionCoverage` in `resource-disk.ts`. Per mount: `usedBytes`, `attributedBytes`, `unmeasuredBytes = max(0, used - attributed)`, `scanComplete` (no row on it truncated or unreadable). Rows go to the longest-prefix mount; a row matching no mount, including the folded `other` row (no path), goes to the first mount. `resource-disk.ui-parity.test.ts` loads the UI module by computed path and pins the two copies on seven fixtures.
- "Conclusive" = every row finished AND the total remainder is no larger than the largest row. Only then do the texts say "Largest consumer(s)". Otherwise they say "Largest measured", put "at least" on a truncated row (`diskRowSizeText`; an unreadable row is "not measurable"), state the remainder with its share of used space (`diskUnmeasuredText`), and ask for a targeted du.
- Surfaces: `resource_status` payload and `diskRecommendation` (`runtime/src/agents/tools/resource-status-tool.ts`), the disk pressure notice table (`runtime/src/gateway/resource-pressure-notices.ts`), and the job alert / recovery-chat line (`diskConsumersLine` in `runtime/src/jobs/resource/pressure-watcher.ts`). The old "9.0 GiB+" notation became "at least 9.0 GiB".
- Payload additions: per mount `attributedMiB`, `unmeasuredMiB`, `scanComplete` (only once attribution has run, so no `scanComplete: true` over zero rows); per row `atLeast` beside the kept `truncated`, and `unreadable`, which the tool used to drop; `disk.attributionAgeMs` (attribution is cached up to 30 minutes while statfs is fresh).
- Skills naming the fields: heal-diskspace, storage-cleanup, shakedown (health row). Doc: `docs/technical/subsystems/resources.md`.

## Live evidence (dev-host, read-only, 2026-10-03)

- dev-host runs `bab13b971` (0.3.284-dev), so the deployed tool is the old one. `oc_resource_status` through `/tools/invoke` on a zz key (`agent:main:zz-f918`): disk elevated, "Largest consumer: runtime-principals (12153 MiB)", 13 rows, one truncated (workspace 7160 MiB), mount keys without any coverage field.
- The lane's builder run on dev-host's real snapshot (`rpc-debug.mjs system.resources.status`, then `buildResourceStatusPayload`): state mount used 189,721 MiB, attributed 27,685, unmeasured 162,036, `scanComplete: false`; "Largest measured: runtime-principals (12153 MiB, scan incomplete); 162036 MiB (85% of used) not measured; confirm with a targeted du before acting on these figures."
- On a bare-metal host whose state dir shares the root filesystem (dev-host), the remainder is mostly the operating system, so the wording there will nearly always be "Largest measured". That is accurate; the texts do not yet say the remainder includes the OS (the Resources page does, via `sharesRootFilesystem`).

## Gotchas met on the way

- `oc_resource_status` is the name `/tools/invoke` accepts; `resource_status` (the runtime's internal name) answers `not_found`.
- `system.resources.status` refuses the shared-token `ws-rpc.cjs` path (`missing scope: operator.read`); `scripts/probes/debug/player-one-test/rpc-debug.mjs` through the paired device reads it.
- A runtime `pnpm test -- <files>` (test-parallel) control run with two files in different groups printed only the failing first group's results and nothing for the second; run each control file on its own so every one shows its own red.

## Current retrieval

- an internal note (disk attribution states what it did not measure)
