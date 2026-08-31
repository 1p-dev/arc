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
  const names = entries
    .map((entry) => entry?.name)
    .filter((name) => typeof name === "string" && name.length > 0);
  const suffix = names.length > 0 ? `: ${names.join(", ")}` : "";
  return `[test-parallel] plan ${entries.length} sub-lane(s)${suffix}`;
}
