/**
 * Update gate: the shipped release notes the walkthrough reads.
 *
 * WHY THE DIRECTORY IS AN ARGUMENT. The notes are content, and content ships
 * with the plugin bundle: the image copies them next to that bundle
 * (`/app/team-orchestration/version-updates`), and bare metal puts them under
 * `~/.openclaw/extensions/team-orchestration/`. The old implementation found
 * them by ADJACENCY -- `import.meta.url` plus `..` -- which quietly depended on
 * this module living inside that bundle. Compiled into the gateway (which lives
 * at `/app`) the same trick resolves a directory no tenant has.
 *
 * That failure is silent, which is what makes it dangerous: a missing directory
 * is legitimately "no pending updates" (some installs ship no notes), so the
 * gate would auto-clear every release, report success, and no operator would
 * ever see a release note again. So the caller that knows where the content
 * lives passes the path in, and an unreadable directory is LOGGED loudly even
 * though the resulting behavior is unchanged.
 */

import * as fs from "fs/promises";
import * as path from "path";

import { compareSemver } from "./semver.js";
import type { UpdateGateLogger } from "./types.js";

export const VERSION_UPDATES_DIRNAME = "version-updates";

/**
 * Lists version strings of shipped update files strictly newer than
 * `lastVersion` and not newer than `currentVersion`. The upper bound guards
 * against notes for a future release landing before the build that carries it.
 *
 * Scans `<shippedUpdatesDir>/<year>/<version>.md`. Non-semver filenames are
 * skipped silently. A missing folder returns `[]` -- no pending updates, not an
 * error -- but says so in the log, because at this layer "absent" and
 * "misconfigured" are indistinguishable and only one of them is fine.
 */
export async function listPendingUpdateVersions(
  lastVersion: string,
  currentVersion: string,
  shippedUpdatesDir: string,
  logger?: UpdateGateLogger,
): Promise<string[]> {
  const log = logger ?? console;
  if (typeof shippedUpdatesDir !== "string" || shippedUpdatesDir.trim().length === 0) {
    log.warn(
      "[update-gate] no shipped release-notes directory was supplied; treating this release as having no notes. " +
        "The gate will auto-clear and the operator will see no release notes: this is a wiring fault, not an empty release.",
    );
    return [];
  }

  let yearEntries: import("fs").Dirent[];
  try {
    yearEntries = await fs.readdir(shippedUpdatesDir, { withFileTypes: true });
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      log.warn(
        `[update-gate] shipped release-notes directory not found at ${shippedUpdatesDir}; treating this release as having no notes. ` +
          "Expected when an install genuinely ships none; otherwise the gate will auto-clear with the operator seeing nothing.",
      );
      return [];
    }
    throw err;
  }

  const pending: string[] = [];
  for (const yearEntry of yearEntries) {
    if (!yearEntry.isDirectory()) continue;
    const yearDir = path.join(shippedUpdatesDir, yearEntry.name);
    let files: string[];
    try {
      files = await fs.readdir(yearDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.toLowerCase().endsWith(".md")) continue;
      const version = file.replace(/\.md$/i, "");
      // Version must be valid semver-ish (at least one digit). Skip anything else.
      if (!/^\d/.test(version)) continue;
      if (compareSemver(version, lastVersion) <= 0) continue;
      if (compareSemver(version, currentVersion) > 0) continue;
      pending.push(version);
    }
  }
  pending.sort((a, b) => compareSemver(a, b));
  return pending;
}
