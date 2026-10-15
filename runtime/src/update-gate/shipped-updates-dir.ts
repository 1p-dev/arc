/**
 * Where the shipped release notes are on THIS installation -- the runtime's
 * answer to the question `plugin/src/updates.ts` answers by adjacency to the
 * plugin bundle (plugin-migration chunk 22, ruling R2 of 2026-08-30).
 *
 * A module of its own, deliberately off `update-gate/index.ts` and off the
 * update-gate seam: the index is reached by four other seams (site-admin's
 * walkthrough actions, the memory and capture hooks, the ACP tools), and the
 * canon's three-layout resolver would ride into every one of their graphs
 * for a fact only the prompt builder reads. While the builder is plugin code
 * the plugin's own function is the right answer; the two agree by
 * construction in every layout, which `shipped-updates-dir.test.ts` pins per
 * layout and `platform-tests/unit/shipped-updates-dir.test.ts` pins against the
 * plugin's answer in a source checkout.
 */

import {
  playerOneBundledContentDirCandidates,
  resolvePlayerOneBundledContentDir,
} from "../canon/bundled-content-dir.js";
import { VERSION_UPDATES_DIRNAME } from "./shipped-notes.js";

type Env = NodeJS.ProcessEnv;

/**
 * The candidate release-notes directories for a given runtime package root.
 * One per layout the content fact knows, which since ruling R4 is one:
 * `<package root>/assets/version-updates` (the former `ops/updates`, shipped
 * as a runtime asset). Exported so the layout can be pinned without a real
 * install.
 */
export function playerOneShippedUpdatesDirCandidates(packageRoot: string | null, env: Env = process.env): string[] {
  return playerOneBundledContentDirCandidates(packageRoot, VERSION_UPDATES_DIRNAME, env);
}

/**
 * The first candidate that exists, else the bare-metal path, so a missing
 * directory keeps the shape `listPendingUpdateVersions` already handles (and
 * logs) rather than becoming an exception at a new layer.
 */
export function resolvePlayerOneShippedUpdatesDir(env: Env = process.env): string {
  return resolvePlayerOneBundledContentDir(VERSION_UPDATES_DIRNAME, env);
}
