/**
 * Whether the page changed under a sequence of steps, and whether an element a
 * step was located to is still there after it did. Pure.
 *
 * `steps` locates every step against one snapshot, so a step that changes the
 * page (a submit that adds a to-do, a click, a select) makes the rest stale. A
 * snapshot after the step, compared by this fingerprint with the one the steps
 * were located against, says whether to locate the rest again; where nothing
 * changed the cheap path stands. What a person typed into a field, and which
 * element has focus, are not changes: a `type` step alone must not look like
 * one.
 */

import { refSignatures } from "../goal/view.js";
import { parseSnapshotValueLine } from "../secret-fields.js";
import { buildLocateCandidates } from "./candidates.js";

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

/** Where an element sits: its landmark, the row above it and the text near it. */
function surroundings(snapshot: string, ref: string): string | null {
  const found = buildLocateCandidates(snapshot).find((candidate) => candidate.ref === ref);
  return found ? `${found.section}\n${found.after}\n${found.near}` : null;
}

type Page = { snapshot: string; url: string };

/**
 * Whether `after` still shows the element `ref` named in `before`: the same address, and the same ref on the same
 * line, its role and name (`refSignatures`). The managed browser keeps an element's ref while its role and name
 * hold, but the Sidekick extension can number refs anew, so where either page has several elements on that line,
 * the element's surroundings must be unchanged too, or the ref may now name a look-alike.
 */
export function stillShows(before: Page, after: Page, ref: string): boolean {
  if (before.url !== after.url) {
    return false;
  }
  const was = refSignatures(before.snapshot);
  const now = refSignatures(after.snapshot);
  const line = was.get(ref);
  if (!line || now.get(ref) !== line) {
    return false;
  }
  const alike = (lines: Map<string, string>) => [...lines.values()].filter((entry) => entry === line).length;
  if (alike(was) === 1 && alike(now) === 1) {
    return true;
  }
  const around = surroundings(before.snapshot, ref);
  return around !== null && around === surroundings(after.snapshot, ref);
}
