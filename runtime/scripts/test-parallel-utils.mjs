const DEFAULT_OUTPUT_CAPTURE_LIMIT = 200_000;

const fatalOutputPatterns = [
  /FATAL ERROR:/i,
  /JavaScript heap out of memory/i,
  /node::OOMErrorHandler/i,
  /ERR_WORKER_OUT_OF_MEMORY/i,
];

export function appendCapturedOutput(current, chunk, limit = DEFAULT_OUTPUT_CAPTURE_LIMIT) {
  if (!chunk) {
    return current;
  }
  const next = `${current}${chunk}`;
  if (next.length <= limit) {
    return next;
  }
  return next.slice(-limit);
}

export function hasFatalTestRunOutput(output) {
  return fatalOutputPatterns.some((pattern) => pattern.test(output));
}

export function formatCapturedOutputTail(output, maxLines = 60, maxChars = 6000) {
  const trimmed = output.trim();
  if (!trimmed) {
    return "";
  }
  const lines = trimmed.split(/\r?\n/u);
  const tailLines = lines.slice(-maxLines);
  const tail = tailLines.join("\n");
  if (tail.length <= maxChars) {
    return tail;
  }
  return tail.slice(-maxChars);
}

export function resolveTestRunExitCode({ code, signal, output, fatalSeen = false, childError }) {
  if (typeof code === "number" && code !== 0) {
    return code;
  }
  if (childError) {
    return 1;
  }
  if (signal) {
    return 1;
  }
  if (fatalSeen || hasFatalTestRunOutput(output)) {
    return 1;
  }
  return code ?? 0;
}

// The runner prints one `[test-parallel] done <name>` line per sub-lane and
// returns early on the first non-zero one, so a log that ends after a failing
// sub-lane looks exactly like a log that was cut off: the reader cannot tell a
// deliberate early return from a truncation, and a summariser has to hedge.
// Announcing the plan before the loop starts makes it decidable in both
// directions -- the planned names are known, so a missing `done` line is either
// explained by an earlier failure or is a real gap.
export function formatSubLanePlanLine(entries) {
  const names = entries.map((entry) => entry?.name).filter((name) => typeof name === "string" && name.length > 0);
  const suffix = names.length > 0 ? `: ${names.join(", ")}` : "";
  return `[test-parallel] plan ${entries.length} sub-lane(s)${suffix}`;
}

// How many vitest workers each sub-lane gets, by host profile. Lifted out of
// test-parallel.mjs so the numbers can be pinned: they are load-bearing (the
// unit lane is the largest in the battery) and a 1,600-line script with no
// exports had nowhere to put a test.
//
// `unit` also governs the shared `channels` sub-lane unless a profile sets
// `channels` explicitly, which is why the low-memory profile now does: its unit
// budget was measured and raised, and the channels lane was not measured.
export function resolveDefaultWorkerBudget({
  testProfile,
  isMacMiniProfile = false,
  highMemLocalHost = false,
  lowMemLocalHost = false,
  localWorkers,
}) {
  if (testProfile === "low") {
    return { unit: 2, unitIsolated: 1, extensions: 4, gateway: 1 };
  }
  if (isMacMiniProfile) {
    return { unit: 3, unitIsolated: 1, extensions: 1, gateway: 1 };
  }
  if (testProfile === "serial") {
    return { unit: 1, unitIsolated: 1, extensions: 1, gateway: 1 };
  }
  if (testProfile === "max") {
    return {
      unit: localWorkers,
      unitIsolated: Math.min(4, localWorkers),
      extensions: Math.max(1, Math.min(6, Math.floor(localWorkers / 2))),
      gateway: Math.max(1, Math.min(2, Math.floor(localWorkers / 4))),
    };
  }
  if (highMemLocalHost) {
    // After peeling measured hotspots into dedicated lanes, the shared
    // unit-fast lane shuts down more reliably with a slightly smaller
    // worker fan-out than the old "max it out" local default.
    return {
      unit: Math.max(4, Math.min(10, Math.floor((localWorkers * 5) / 8))),
      unitIsolated: Math.max(1, Math.min(2, Math.floor(localWorkers / 6) || 1)),
      extensions: Math.max(1, Math.min(4, Math.floor(localWorkers / 4))),
      gateway: Math.max(2, Math.min(6, Math.floor(localWorkers / 2))),
    };
  }
  if (lowMemLocalHost) {
    // Sub-64 GiB local hosts. The unit budget was 2 for every such host, on the
    // grounds that they OOM under large vmFork runs -- a rationale written for
    // the vmForks pool, while the unit lane has defaulted to THREADS since
    // 2026-03-22. Measured 2026-09-03 on a 6-core / 21 GiB Linux host against a
    // fixed 219-file subset of the unit lane, three runs each, counts identical
    // every time (218 passed + 1 skipped, 2082 passed + 4 skipped):
    //
    //   2 workers  242 / 199 / 203 s   peak used 11.8 / 6.6 / 6.5 GiB
    //   3 workers  154 s               peak used 6.7 GiB
    //   4 workers  132 / 126 / 145 s   peak used 9.7 / 7.0 / 6.9 GiB   <- -37%
    //   6 workers  214 s               peak used 18.8 GiB of 21        <- regresses, and nearly exhausts the host
    //
    // So the memory caution is right about 6 and wrong about 4. The cap stays
    // at 4 because 6 is where both the time and the memory turn; the floor
    // stays at 2 for a host with few cores.
    return {
      unit: Math.max(2, Math.min(4, localWorkers - 2)),
      unitIsolated: 1,
      extensions: 4,
      gateway: 1,
      // Unmeasured: keep the channels sub-lane on the old shared value.
      channels: 2,
    };
  }
  // 64-95 GiB local hosts: conservative split with some parallel headroom.
  return {
    unit: Math.max(2, Math.min(8, Math.floor(localWorkers / 2))),
    unitIsolated: 1,
    extensions: Math.max(1, Math.min(4, Math.floor(localWorkers / 4))),
    gateway: 1,
  };
}

// Keep worker counts predictable for local runs; trim macOS CI workers to avoid
// worker crashes/OOM. In CI on linux/windows, prefer Vitest defaults to avoid
// cross-test interference from lower worker counts.
export function resolveMaxWorkersForRun(name, { budget, resolvedOverride = null, isCI = false, isMacOS = false }) {
  if (resolvedOverride) {
    return resolvedOverride;
  }
  if (isCI && !isMacOS) {
    return null;
  }
  if (isCI && isMacOS) {
    return 1;
  }
  if (name.endsWith("-threads")) {
    return 1;
  }
  if (name.endsWith("-isolated")) {
    return 1;
  }
  if (name.startsWith("unit-heavy-")) {
    return budget.unitIsolated;
  }
  if (name === "extensions") {
    return budget.extensions;
  }
  if (name === "gateway") {
    return budget.gateway;
  }
  if (name === "channels") {
    return budget.channels ?? budget.unit;
  }
  return budget.unit;
}

/**
 * How one sub-lane runs under the shard environment: the vitest invocations it
 * makes (each a list of extra args, `--shard i/n` or none), or none at all when
 * this shard has nothing of it. Pure, so `run()` and the JSON listing that the
 * battery's changed-files selection reads cannot disagree about it.
 *
 *   explicitFilterCount  the entry's positional file filters or the length of
 *                        its include file's list, or null for an entry that
 *                        globs (the config's own include)
 *   assignedShard        the top-level shard a single-file entry was given, if any
 *
 * Vitest needs the shard count strictly below the number of files it resolves,
 * so an entry with k explicit files shards at most k-1 ways; one that cannot
 * shard at all runs whole on the one shard it was assigned to.
 */
export function planEntryShards({ explicitFilterCount, assignedShard, shardCount, shardIndex }) {
  if (assignedShard !== undefined && assignedShard !== null) {
    if (shardIndex !== null && shardIndex !== assignedShard) {
      return { skip: true, runs: [] };
    }
    return { skip: false, runs: [[]] };
  }
  const effectiveShardCount =
    explicitFilterCount === null ? shardCount : Math.min(shardCount, Math.max(1, explicitFilterCount - 1));
  if (effectiveShardCount <= 1) {
    if (shardIndex !== null && shardIndex > effectiveShardCount) {
      return { skip: true, runs: [] };
    }
    return { skip: false, runs: [[]] };
  }
  if (shardIndex !== null) {
    if (shardIndex > effectiveShardCount) {
      return { skip: true, runs: [] };
    }
    return { skip: false, runs: [["--shard", `${shardIndex}/${effectiveShardCount}`]] };
  }
  return {
    skip: false,
    runs: Array.from({ length: effectiveShardCount }, (_, k) => ["--shard", `${k + 1}/${effectiveShardCount}`]),
  };
}

/**
 * The key a selection file names a sub-lane by. The index makes it unique:
 * two isolated files with one basename give two sub-lanes of one name.
 */
export function entrySelectionKey(entry, index) {
  return `${String(index)}:${entry.name}`;
}

/**
 * SELECT MODE (PLAYER_ONE_TEST_SELECT_FILE). The battery's changed-files run
 * has already decided which files of each sub-lane to run -- for one slice,
 * from the JSON listing -- so here each sub-lane runs exactly those files and
 * nothing else: no shard, no single-shard assignment, and a sub-lane with none
 * is skipped by name.
 *
 * `selection.entries` maps entrySelectionKey -> package-relative test files.
 * Returns the entries to run (each with its files in `selectedFiles`), the ones
 * skipped, and the selection keys that matched no entry -- which the caller
 * must refuse, because a selection drawn up for a different plan would run
 * nothing and say nothing.
 */
export function applyTestSelection(entries, selection) {
  const wanted = selection && typeof selection === "object" && selection.entries ? selection.entries : {};
  const keys = new Set(Object.keys(wanted));
  const run = [];
  const skipped = [];
  entries.forEach((entry, index) => {
    const key = entrySelectionKey(entry, index);
    keys.delete(key);
    const files = Array.isArray(wanted[key])
      ? wanted[key].filter((file) => typeof file === "string" && file.length > 0)
      : [];
    if (files.length === 0) {
      skipped.push(entry);
      return;
    }
    run.push({ ...entry, selectedFiles: [...new Set(files)] });
  });
  return { run, skipped, unknownKeys: [...keys] };
}
