/**
 * Shared bound on content-bearing tool payloads, in both directions.
 *
 * Whole-payload tool paths were OOM-killing the runtime. Measured on a 64 MB
 * text file, a read that went readFile -> base64 -> Buffer -> utf-8 peaked at
 * ~386 MB RSS (6x the file) and a read/write round trip at ~472 MB (7.4x).
 * Almost all of it is off-heap -- Buffers and external strings -- so
 * `--max-old-space-size` does not govern it and the container OOM-kills the
 * process rather than V8 throwing. The same payloads were then persisted into
 * session transcripts, which is how single sessions reached 50 MB of JSONL.
 *
 * Every content-bearing tool should route its payloads through this module so
 * the thresholds, the wording and the reference shape stay in one place and
 * new tools inherit the bound by default.
 *
 * Two tiers, deliberately different in character:
 *
 *   WARN  advisory only, never blocks. Tells the agent there is a cheaper tool
 *         for what it just did. Phrased so that a deliberate large write is not
 *         nagged into changing course.
 *   BOUND enforced. Content above the inline limit is carried as a reference
 *         (path, size, sha256, preview) rather than copied, matching the shape
 *         the inbound attachment lane already uses.
 */

/** What the payload is, which decides how expensive it is to carry. */
export type ToolPayloadKind = "text" | "base64";

/**
 * Advisory thresholds, per content kind.
 *
 * base64 is lower because it pays decode copies on the way through (a base64
 * string plus its decoded Buffer is ~2.3x the underlying bytes) and because it
 * is the signature of the media-production jobs that triggered the OOM kills.
 * text is high enough that writing a large HTML page, source file or report is
 * never nagged.
 */
export const TOOL_PAYLOAD_WARN_BYTES: Record<ToolPayloadKind, number> = {
  text: 4 * 1024 * 1024,
  base64: 1 * 1024 * 1024,
};

/** Human-readable byte size for messages addressed to an agent. */
export function formatPayloadBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Decide whether a string is base64-ish. Only consulted when the caller has no
 * better signal (an explicit kind, or a known-binary MIME type).
 */
export function classifyToolPayload(value: string, sampleChars = 2_048): ToolPayloadKind {
  if (value.length < 64) {
    return "text";
  }
  const sample = value.slice(0, Math.min(sampleChars, value.length));
  return /^[A-Za-z0-9+/\r\n]*={0,2}$/.test(sample) ? "base64" : "text";
}

export type ToolPayloadSituation =
  /** Creating or wholly rewriting a file from inline content. */
  | "write"
  /** Returning file content to the model. */
  | "read";

export type ToolPayloadAdviceInput = {
  bytes: number;
  kind: ToolPayloadKind;
  situation: ToolPayloadSituation;
  /** Path being written or read, used to make the advice concrete. */
  path?: string;
  /**
   * How many times in a row this session has fully rewritten this same path,
   * including the current write. 2 or more is the flagged anti-pattern.
   */
  consecutiveRewrites?: number;
};

/**
 * Build the advisory note for a payload, or undefined when it is within the
 * warn threshold for its kind.
 *
 * The wording routes to tools that already exist, because the cheapest fix is
 * almost always a tool the agent already has.
 */
export function buildToolPayloadWarning(input: ToolPayloadAdviceInput): string | undefined {
  const threshold = TOOL_PAYLOAD_WARN_BYTES[input.kind];
  if (input.bytes <= threshold) {
    return undefined;
  }

  const size = formatPayloadBytes(input.bytes);
  const where = input.path ? ` to '${input.path}'` : "";

  if (input.situation === "read") {
    return (
      `Note: this returned ${size} of ${input.kind === "base64" ? "binary" : "text"} content. ` +
      "Fine if that is what you intended. Large reads consume context and are re-sent on every " +
      "later turn -- if you only needed part of it, use workspace_search to locate the section, " +
      "or process the file on disk with exec instead of reading it into the conversation."
    );
  }

  const rewrites = input.consecutiveRewrites ?? 0;
  if (rewrites >= 2) {
    return (
      `Note: this is full rewrite #${rewrites} of '${input.path ?? "this file"}' in a row, ${size} each time. ` +
      "Fine if that is what you intended, but every full rewrite embeds the whole file in the " +
      "transcript again, so N polish passes over an M-byte file cost N x M. " +
      "For partial changes use workspace_edit_file -- it sends only the substring you are changing."
    );
  }

  if (input.kind === "base64") {
    return (
      `Note: this wrote ${size} of inlined binary content${where}. Fine if that is what you intended. ` +
      "Binary sent as base64 costs several copies of itself in memory on the way through. " +
      "Prefer generating the file on disk via exec and passing its path (source_path) instead of " +
      "inlining content."
    );
  }

  return (
    `Note: this wrote ${size} of content${where} in one call. Fine if that is what you intended. ` +
    "For a partial change to an existing file use workspace_edit_file -- it sends only the " +
    "substring you are changing. For large generated output, produce it on disk via exec and pass " +
    "the path (source_path) rather than inlining content."
  );
}

/**
 * Tracks consecutive full rewrites of the same path, so the warning can harden
 * on the second and later ones.
 *
 * Keyed by caller scope (session) plus path. Bounded: the map keeps only the
 * most recent paths per scope, because it exists to spot a hot loop, not to be
 * an audit log.
 */
const MAX_TRACKED_PATHS = 64;

const rewriteCounts = new Map<string, Map<string, number>>();

function scopeMap(scope: string): Map<string, number> {
  let map = rewriteCounts.get(scope);
  if (!map) {
    map = new Map();
    rewriteCounts.set(scope, map);
    // Bound the number of live scopes the same way we bound paths.
    if (rewriteCounts.size > MAX_TRACKED_PATHS) {
      const oldest = rewriteCounts.keys().next().value;
      if (oldest !== undefined) {
        rewriteCounts.delete(oldest);
      }
    }
  }
  return map;
}

/**
 * Record a full-file write and return how many consecutive full writes this
 * scope has now made to this path. A write to a different path does not reset
 * other paths' counts: agents interleave files, and an alternating rewrite loop
 * over two files is the same anti-pattern.
 */
export function recordFullRewrite(scope: string, path: string): number {
  const map = scopeMap(scope);
  const next = (map.get(path) ?? 0) + 1;
  map.delete(path);
  map.set(path, next);
  if (map.size > MAX_TRACKED_PATHS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  return next;
}

/** Forget a path's rewrite history, e.g. after a surgical edit succeeds. */
export function clearFullRewrites(scope: string, path: string): void {
  rewriteCounts.get(scope)?.delete(path);
}

/** Test seam: drop all tracked state. */
export function resetFullRewriteTracking(): void {
  rewriteCounts.clear();
}
