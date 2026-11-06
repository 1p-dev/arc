/**
 * What a send says it changed (private-repo/1p/plans/shared-documents/ D17, lanes/files-and-wake.md
 * L13 and L14): a unified patch against the bytes it was built on when the bytes
 * are text, sizes when they are not, and "unmeasured" when no diff can be
 * computed within bounds or the base bytes are not here.
 *
 * Details are data a peer sends, never instructions; the receiver re-reads them
 * through `parseSendDetails`, which keeps only the known fields and refuses past
 * the 256 KiB cap (D16). Pure: no I/O, no clock beyond the diff library's own
 * timeout.
 *
 * The text rule is the tab's (`ui/src/lib/file-mime.ts` `readTextBytes`): a
 * UTF-16 file is text only with its byte-order mark, anything else must decode
 * as UTF-8 with no NUL in its first 8,000 bytes. `send-details.ui-parity.test.ts`
 * runs both over one corpus, so the tab and the runtime never call the same
 * bytes two things.
 */

import { OMIT_HEADERS, formatPatch, parsePatch, structuredPatch, type StructuredPatchHunk } from "diff";
import { SHARE_DETAILS_MAX_BYTES } from "./types.js";

/** How far into a file a NUL marks it as binary (the tab's `BINARY_SNIFF_BYTES`). */
const BINARY_SNIFF_BYTES = 8000;
/** Each side of a diff at most this many bytes: the tab's edit ceiling (`MAX_EDITABLE_TEXT_BYTES`). */
export const SHARE_DIFF_MAX_SIDE_BYTES = 4 * 1024 * 1024;
/** A patch shipped whole only under this; past it, the first hunks that fit (D16). */
export const SHARE_PATCH_MAX_BYTES = 64 * 1024;
const DIFF_CONTEXT_LINES = 3;
const DIFF_MAX_EDIT_LENGTH = 10_000;
const DIFF_TIMEOUT_MS = 250;

export type ShareSendDetails =
  | {
      kind: "text";
      added: number;
      removed: number;
      hunkCount: number;
      /** Unified hunks, no file headers. */
      patch: string;
      /** False when only the first hunks fit under 64 KiB. */
      patchComplete: boolean;
      computedBy: "sender" | "receiver";
    }
  | { kind: "binary"; sizeBefore: number | null; sizeAfter: number }
  | { kind: "unmeasured"; why: "too_large" | "timeout" | "no_base_bytes" | "no_base" };

export type ShareSendDetailsKind = ShareSendDetails["kind"];

function utf16Encoding(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return "utf-16le";
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return "utf-16be";
  }
  return null;
}

/** The text in these bytes, or null when the tab would not call them text. */
export function classifyShareText(bytes: Uint8Array): string | null {
  const utf16 = utf16Encoding(bytes);
  if (!utf16 && bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return null;
  }
  let text: string;
  try {
    text = new TextDecoder(utf16 ?? "utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (utf16 && text.slice(0, BINARY_SNIFF_BYTES).includes("\u0000")) {
    return null;
  }
  return text;
}

function countLines(hunks: readonly StructuredPatchHunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) {
        added += 1;
      } else if (line.startsWith("-")) {
        removed += 1;
      }
    }
  }
  return { added, removed };
}

function hunkText(hunk: StructuredPatchHunk): string {
  return formatPatch(
    { oldFileName: "", newFileName: "", oldHeader: undefined, newHeader: undefined, hunks: [hunk] },
    OMIT_HEADERS,
  );
}

/** The whole patch when it fits, else the first hunks that do. */
function boundedPatch(hunks: readonly StructuredPatchHunk[]): { patch: string; complete: boolean } {
  let patch = "";
  for (const hunk of hunks) {
    const next = hunkText(hunk);
    if (Buffer.byteLength(patch, "utf8") + Buffer.byteLength(next, "utf8") > SHARE_PATCH_MAX_BYTES) {
      return { patch, complete: false };
    }
    patch += next;
  }
  return { patch, complete: true };
}

/**
 * The details of one send. `base` is the bytes the send was built on: `null`
 * when it was built on nothing, `"unavailable"` when a base hash is known but
 * its bytes are not here (L14), else the bytes.
 */
export function buildSendDetails(params: {
  base: Uint8Array | null | "unavailable";
  next: Uint8Array;
  computedBy: "sender" | "receiver";
  /** For a test: the clock the timeout is measured on. */
  now?: () => number;
}): ShareSendDetails {
  const nextText = classifyShareText(params.next);
  if (params.base === null) {
    return nextText === null
      ? { kind: "binary", sizeBefore: null, sizeAfter: params.next.byteLength }
      : { kind: "unmeasured", why: "no_base" };
  }
  if (params.base === "unavailable") {
    return { kind: "unmeasured", why: "no_base_bytes" };
  }
  const baseText = classifyShareText(params.base);
  if (baseText === null || nextText === null) {
    return { kind: "binary", sizeBefore: params.base.byteLength, sizeAfter: params.next.byteLength };
  }
  if (params.base.byteLength > SHARE_DIFF_MAX_SIDE_BYTES || params.next.byteLength > SHARE_DIFF_MAX_SIDE_BYTES) {
    return { kind: "unmeasured", why: "too_large" };
  }
  const now = params.now ?? Date.now;
  const started = now();
  const patch = structuredPatch("", "", baseText, nextText, undefined, undefined, {
    context: DIFF_CONTEXT_LINES,
    maxEditLength: DIFF_MAX_EDIT_LENGTH,
    timeout: DIFF_TIMEOUT_MS,
  });
  if (!patch) {
    return { kind: "unmeasured", why: now() - started >= DIFF_TIMEOUT_MS ? "timeout" : "too_large" };
  }
  const { added, removed } = countLines(patch.hunks);
  const bounded = boundedPatch(patch.hunks);
  return {
    kind: "text",
    added,
    removed,
    hunkCount: patch.hunks.length,
    patch: bounded.patch,
    patchComplete: bounded.complete,
    computedBy: params.computedBy,
  };
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const UNMEASURED_WHY = new Set(["too_large", "timeout", "no_base_bytes", "no_base"]);

/**
 * A peer's details, whitelisted: the known fields of one known kind and nothing
 * else, or null when they are malformed or past the cap (D16, `invalid_details`).
 */
export function parseSendDetails(raw: unknown): ShareSendDetails | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(raw), "utf8");
  } catch {
    return null;
  }
  if (size > SHARE_DETAILS_MAX_BYTES) {
    return null;
  }
  const value = raw as Record<string, unknown>;
  switch (value.kind) {
    case "text": {
      const added = count(value.added);
      const removed = count(value.removed);
      const hunkCount = count(value.hunkCount);
      if (
        added === null ||
        removed === null ||
        hunkCount === null ||
        typeof value.patch !== "string" ||
        typeof value.patchComplete !== "boolean" ||
        (value.computedBy !== "sender" && value.computedBy !== "receiver")
      ) {
        return null;
      }
      return {
        kind: "text",
        added,
        removed,
        hunkCount,
        patch: value.patch,
        patchComplete: value.patchComplete,
        computedBy: value.computedBy,
      };
    }
    case "binary": {
      const sizeAfter = count(value.sizeAfter);
      const sizeBefore = value.sizeBefore === null ? null : count(value.sizeBefore);
      if (sizeAfter === null || (value.sizeBefore !== null && sizeBefore === null)) {
        return null;
      }
      return { kind: "binary", sizeBefore, sizeAfter };
    }
    case "unmeasured":
      return typeof value.why === "string" && UNMEASURED_WHY.has(value.why)
        ? { kind: "unmeasured", why: value.why as Extract<ShareSendDetails, { kind: "unmeasured" }>["why"] }
        : null;
    default:
      return null;
  }
}

/** The hunks of a stored patch, for the sends list (A15); none when it does not parse. */
export function hunkListFromPatch(patch: string): StructuredPatchHunk[] {
  if (!patch) {
    return [];
  }
  try {
    return parsePatch(patch).flatMap((file) => file.hunks);
  } catch {
    return [];
  }
}
