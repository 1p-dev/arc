> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Boot blocks on current main, measured in the CI boot matrix under a CPU ceiling (#824)

2026-09-25, lane {e2e}, branch `lane/boot-blocks-824`. Diagnosed and fixed from CI only.

## The boot matrix had not run since 2026-09-03 (#857)

Every battery's `boot_matrix` job ended in 1 to 7 minutes with `boot-matrix SKIPPED (harness base image unreachable: node:24-bookworm@sha256:...)` and concluded success. The preflight ran `docker manifest inspect` on the pinned `name:tag@digest`; the Docker CLI fetches such a reference by its tag and then verifies the tag's current manifest against the digest, so once `24-bookworm` moved on the check failed on every run while the digest itself (what `docker build` pulls) stayed reachable. Fixed in 9737b2231: the preflight inspects `node@sha256:...` and prints the registry's error. The same commit adds `run.sh --cpus <n>` / `BOOT_MATRIX_CPUS` (a `docker run --cpus` ceiling on every boot), `BOOT_MATRIX_SHAPES`, and counts `boot-cpu-record.json` as volatile in `check.mjs` (the boot CPU profiler rewrites it each boot). A workflow change only takes effect when the dispatch uses that branch's workflow: `gh workflow run battery.yml --ref <branch> -f ref=<sha> -f lanes=web-sdk -f boot_matrix=yes`.

## What the boot does now, per CPU budget

- `--cpus 1` (a tenant's limit, runner otherwise idle; run 36133115744): ready in 7 s (10 s on a first boot), one block of 0.49-0.56 s per boot at ~100% CPU, which ends 0.2-0.3 s BEFORE the gateway listens (the startup plugin load), and after listen nothing over 0.31 s. `core-before-plugin` is about 5 s. No block reaches 2 s, so the boot CPU profiler never arms at this budget.
- `--cpus 0.2` (a starved tenant; example-cluster's blocks ran at 7-37% CPU share; run 36134990440): blocks stretch ~5x, the profiler arms from boot 2 and names frames. Ranking, boots 2-3 of tenant171 and tenant-fresh:
  1. 3.1-3.3 s, pre-listen: the startup plugin load (`loadGatewayPlugins` -> plugin loader; `jitiRequire` ~300 ms self for whatsapp, which the boot's own seed convergence writes into `plugins.load.paths` as `/app/dist/extensions/whatsapp`, so it loads as a config-path plugin through jiti; Node's `package_json_reader get` 276-769 ms; GC 500-800 ms).
  2. 1.2-1.5 s, pre- or around listen: the model catalogue build (`model-catalog.js`, `pi-model-discovery.js`), the model lane's code, not touched here.
  3. 1.0-1.1 s, just AFTER ready: the boot timing summary, printed as ~150 separate `info` calls (subsystem logger -> tslog `getMeta` -> file append + console write), GC 400-490 ms. The summaries were 387 of 614 log lines of a settled boot.
  4. 1.0-1.2 s around listen: `gateway-cli.js:707 (anonymous)` with Node module loading frames (`package_json_reader`), and once `health.js` with `readdirp._exploreDir` (1.4 s).

## Fixes (0fec3cf5c, 81b4d6bf8)

- The boot summary is one multi-line log record per print instead of one call per row. Same text.
- The file logger sets tslog's `hideLogPositionForProduction: true`. tslog captured a caller position (a `new Error()` plus a stack parse) on every line because its DEFAULT pretty template names the file, although a `hidden` logger never renders it. Measured with our transport: 79-95 us a line with the capture, 16-25 us without. The position was always `subsystem.ts`'s own `logToFile` call for subsystem loggers; no reader uses `_meta.path` (the diagnostics-otel exporter treats it as optional).

Measured, `--cpus 0.2`, boots 2-3 of both shapes, before (run 36134990440) -> after (run 36138797917, same harness):
- the logging block is gone from every profiled boot: before `info`-burst blocks of 1099 and 1005 ms (tenant-fresh) and 1184 ms with logger frames (tenant171); after, no attributed block names the logger;
- blocks in the 3 s after ready, tenant-fresh: [1099] and [1005] -> [410, 206] and [301, 487];
- blocked time after listen, mean of four boots: 3790 -> 2697 ms; all blocked time: 7721 -> 6370 ms; blocks per boot 7-8 -> 4-6.
- Not improved: the largest post-listen block in a boot (910-1184 -> 904-1406 ms), which is now item 4 or the model catalogue.

## Left, ranked

1. The pre-listen plugin load (3.1-3.3 s at 0.2 CPU, ~0.55 s CPU). Whatsapp's config load path puts a compiled bundled plugin through jiti; loading it natively like a bundled entry would remove ~300 ms of jiti self time, but it changes how config-path plugins load (#824's d5ccca5ee deliberately left them on jiti).
2. The model catalogue build around listen (model lane).
3. Module loading after listen at `gateway-cli.js:707`, and the `health.js` readdirp walk.

## Curation follow-up

Obvious related nodes: `engram/concepts/workflows/gateway-readiness-and-event-loop-safety.md`, an internal plan, `scripts/boot-matrix/README.md` (updated with `--cpus` and how the profiler arms across boots).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

## Current retrieval

- [gateway readiness and event loop safety](../../../concepts/workflows/gateway-readiness-and-event-loop-safety.md)
- an internal note
