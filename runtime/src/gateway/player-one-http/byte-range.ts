/**
 * One owner for `Range: bytes=...`, on every route in this runtime that serves
 * a file.
 *
 * Extracted from `handleWorkspaceFile`, which had the only implementation and
 * had it wrong in two ways that a second copy would have inherited:
 *
 *   `bytes=-500`  RFC 9110 section 14.1.2 calls this a SUFFIX range: the last
 *                 500 bytes. The regex read the empty first group as 0 and
 *                 served the FIRST 501 bytes instead -- the right length of the
 *                 wrong part of the file, which is the shape of corruption a
 *                 media player reports as "the file is broken".
 *   `bytes=-`     Neither bound. The same regex accepted it as the whole file.
 *
 * Both are fixed here and pinned by this module's tests, and the workspace
 * handler now calls this rather than carrying its own.
 *
 * WHAT IS DELIBERATELY NOT SUPPORTED: more than one range in a request. Serving
 * several means `multipart/byteranges`, which no caller in this tree asks for
 * and which would be a second body format to get right; RFC 9110 permits a
 * server to answer 416 instead, and that is what this returns.
 *
 * Pure. No I/O, no state, nothing about HTTP beyond the header's own grammar.
 */

/**
 * What one `Range` header asked for.
 *
 * `absent` and `unsatisfiable` are separate answers because they lead to
 * different responses: no header at all is an ordinary 200, and a header this
 * build will not serve is a 416 that must carry the full length so the caller
 * can correct itself. Collapsing them is how a malformed range quietly becomes
 * a whole-file download -- which on a resume path means appending the start of
 * a file to the middle of a partial one.
 */
export type ByteRangeRequest =
  | { kind: "absent" }
  | { kind: "unsatisfiable" }
  /** Inclusive offsets, already clamped to the file. `end` is never past `size - 1`. */
  | { kind: "range"; start: number; end: number };

const SINGLE_BYTE_RANGE = /^bytes=(\d*)-(\d*)$/;

/** A non-negative integer that survives the round trip. Rejects `1e3`, `+1`, huge values. */
function parseOffset(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Resolve one `Range` header against a known content length.
 *
 * `sizeBytes` must be the real length of what will be served. A zero-length
 * file is unsatisfiable for every range, which is what RFC 9110 requires and
 * what stops a `bytes=0-` on an empty file producing `bytes 0--1/0`.
 */
export function resolveByteRange(header: string | undefined, sizeBytes: number): ByteRangeRequest {
  if (header === undefined) {
    return { kind: "absent" };
  }
  const trimmed = header.trim();
  if (trimmed === "") {
    return { kind: "absent" };
  }
  const match = SINGLE_BYTE_RANGE.exec(trimmed);
  if (!match) {
    // Another unit, several ranges, or something unreadable. All 416: this
    // build serves one `bytes` range or none.
    return { kind: "unsatisfiable" };
  }
  const rawFirst = match[1] ?? "";
  const rawLast = match[2] ?? "";
  if (rawFirst === "" && rawLast === "") {
    return { kind: "unsatisfiable" };
  }
  if (sizeBytes <= 0) {
    return { kind: "unsatisfiable" };
  }

  if (rawFirst === "") {
    // Suffix range: the last `rawLast` bytes. A suffix longer than the file is
    // the whole file, which RFC 9110 says explicitly and which is the one place
    // an over-large number is not an error.
    const suffix = parseOffset(rawLast);
    if (suffix === null || suffix === 0) {
      return { kind: "unsatisfiable" };
    }
    return { kind: "range", start: Math.max(sizeBytes - suffix, 0), end: sizeBytes - 1 };
  }

  const start = parseOffset(rawFirst);
  if (start === null || start >= sizeBytes) {
    return { kind: "unsatisfiable" };
  }
  if (rawLast === "") {
    return { kind: "range", start, end: sizeBytes - 1 };
  }
  const last = parseOffset(rawLast);
  if (last === null || last < start) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "range", start, end: Math.min(last, sizeBytes - 1) };
}

/** The `Content-Range` a 416 carries, so the caller learns the real length. */
export function unsatisfiedContentRange(sizeBytes: number): string {
  return `bytes */${sizeBytes}`;
}

/** The `Content-Range` a 206 carries. */
export function satisfiedContentRange(start: number, end: number, sizeBytes: number): string {
  return `bytes ${start}-${end}/${sizeBytes}`;
}
