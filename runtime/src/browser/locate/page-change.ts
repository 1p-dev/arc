/**
 * Whether the page changed under a sequence of steps. Pure.
 *
 * `steps` locates every step against one snapshot, so a step that changes the
 * page (a submit that adds a to-do, a click, a select) makes the rest stale. A
 * snapshot after the step, compared by this fingerprint with the one the steps
 * were located against, says whether to locate the rest again; where nothing
 * changed the cheap path stands. What a person typed into a field, and which
 * element has focus, are not changes: a `type` step alone must not look like
 * one.
 */

import { parseSnapshotValueLine } from "../secret-fields.js";

const hash = (text: string): number => {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) {
    h = (h * 31 + text.charCodeAt(i)) | 0;
  }
  return h;
};

/** A line as the page's structure: no value in a field, no focus or cursor marks. */
function structureOf(line: string, index: number): string {
  const parsed = parseSnapshotValueLine(line, index);
  const base = parsed ? `${parsed.indent}- ${parsed.key}` : line;
  return base.replace(/ \[(?:active|cursor=[^\]]*)\]/g, "");
}

/** The address and a hash of the snapshot's structure. */
export function pageStructureFingerprint(url: string, snapshot: string): string {
  return `${url}#${hash(snapshot.split("\n").map(structureOf).join("\n"))}`;
}
