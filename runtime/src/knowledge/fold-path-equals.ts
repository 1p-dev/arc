import { isSamePath } from "../canon/paths.js";

/**
 * Fold paths, compared through the canon API.
 *
 * Both sides are wire values: `project.root_path` is what FOLD has stored and
 * `expectedRoot` is `toFoldPath(...)` of a PERSISTED `memory_systems` row. On
 * a host with no `FOLD_WORKSPACE_PREFIX` those are local paths, so the two
 * spellings of the config home reach here directly -- and a raw comparison
 * reads a healthy binding as a root mismatch, which sends the heal to
 * RELOCATE (and re-index) every project it owns.
 *
 * `realpath: false` is deliberate and load-bearing: with a prefix set these
 * are paths inside FOLD's container, which do not exist on this filesystem and
 * must never be resolved against it.
 */
export function foldPathEquals(left: string, right: string): boolean {
  const l = left.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = right.replace(/\\/g, "/").replace(/\/+$/, "");
  return l === r || isSamePath(l, r, { realpath: false });
}
