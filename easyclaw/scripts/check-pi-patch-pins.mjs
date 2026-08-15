#!/usr/bin/env node
// The Pi patch file's SHA-256 is recorded in three places that must agree.
// They drift silently: any edit to the patch changes its hash, including an
// edit that only touches a comment inside the patched payload. On 2026-08-14 a
// planning-docs reorganisation rewrote one documentation path inside the
// dist/core/sdk.js hunk and broke every deploy, because npm fails closed in
// postinstall while pnpm fails OPEN -- a stale lock hash makes it install the
// previous patch, so the build dies later at type-check on subpaths the old
// patch never added.
//
// This check is static and cheap, so it runs in `pnpm check` and catches the
// drift at lint time instead of at deploy time.
//
// It also verifies the FOURTH pin, the per-file pristine/patched pairs in
// PI_CODING_AGENT_PATCH_TARGETS. That one is the reason the same incident kept
// failing after the three hashes above already agreed: the doc-path rewrite
// landed inside the dist/core/sdk.js hunk, so the patched OUTPUT changed too
// and the installer went on refusing. Verifying it needs no pristine
// reinstall -- see verifyTargetHashes below.
//
// Execution is gated behind a direct-invocation check so the self-test
// (check-pi-patch-pins.selftest.test.ts) can import verifyTargetHashes
// without running the repo-wide checks or risking a process.exit.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  applyUnifiedFilePatch,
  PI_CODING_AGENT_PATCH_CONTRACT,
  PI_CODING_AGENT_PATCH_SHA256,
  PI_CODING_AGENT_PATCH_TARGETS,
} from "./apply-pi-coding-agent-patch.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const patchRelativePath = "patches/@earendil-works__pi-coding-agent@0.82.0.patch";
const lockRelativePath = "pnpm-lock.yaml";
const patchPath = path.join(packageRoot, patchRelativePath);

function fail(lines) {
  console.error(`check-pi-patch-pins: FAILED\n${lines.join("\n")}`);
  process.exit(1);
}

/**
 * Verify each target's recorded (pristine, patched) pair against the CURRENT
 * patch text, which is the pin the three whole-file hashes cannot see.
 *
 * No pristine reinstall is needed, because the patch itself carries both views
 * of every hunk:
 *
 *   - A file the patch CREATES has no pristine side, so applying it forward to
 *     an empty source reproduces the whole file. That needs no install at all.
 *   - Any other target is round-tripped through the installed copy: reverse the
 *     patch out of a patched file and the result must be the recorded pristine,
 *     or apply it to a pristine file and the result must be the recorded patched.
 *     Either direction proves the pair and the patch text still agree.
 *
 * An installed file matching NEITHER hash means the tree is mid-drift -- most
 * often the patch moved while node_modules still holds the previous payload,
 * which is exactly the state that makes a build fail later on subpaths the old
 * patch never added. Report it rather than silently passing.
 *
 * `options` is injectable for the self-test (targets, piRoot); production
 * callers pass nothing.
 */
export function verifyTargetHashes(patchText, options = {}) {
  const targets = options.targets ?? PI_CODING_AGENT_PATCH_TARGETS;
  const piRoot =
    options.piRoot ??
    path.join(
      packageRoot,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent", // pii-ok: scoped package path
    );
  const installed = existsSync(piRoot);
  const problems = [];
  let checked = 0;
  let skipped = 0;

  for (const target of targets) {
    const { relativePath, pristineSha256, patchedSha256 } = target;
    const roundTrip = (source, opts) => {
      try {
        return sha256(applyUnifiedFilePatch(source, patchText, relativePath, opts));
      } catch (error) {
        // Reads as a corrupt patch, and almost never is. A context mismatch
        // here means the payload for THIS file moved while its recorded pair
        // stayed behind, so the hunks no longer line up with the copy on disk.
        problems.push(
          `  ${relativePath}: the patch no longer lines up with the installed copy.\n` +
            `    ${error instanceof Error ? error.message : error}\n` +
            "    The payload for this file changed without its pristine/patched pair\n" +
            "    being re-stamped (or node_modules predates the change: `pnpm install`\n" +
            "    to rule that out, which fails closed with the actual hashes).",
        );
        return null;
      }
    };

    if (pristineSha256 === null) {
      const produced = roundTrip("", {});
      if (produced && produced !== patchedSha256) {
        problems.push(
          `  ${relativePath} (created by the patch)\n` +
            `    manifest patchedSha256: ${patchedSha256}\n` +
            `    patch actually yields : ${produced}`,
        );
      }
      checked += 1;
      continue;
    }

    if (!installed) {
      skipped += 1;
      continue;
    }

    const filePath = path.join(piRoot, relativePath);
    if (!existsSync(filePath)) {
      problems.push(`  ${relativePath}: listed in the manifest but missing from the package.`);
      continue;
    }
    const current = sha256(readFileSync(filePath, "utf8"));
    if (current === patchedSha256) {
      const pristine = roundTrip(readFileSync(filePath, "utf8"), { reverse: true });
      if (pristine && pristine !== pristineSha256) {
        problems.push(
          `  ${relativePath} (installed patched)\n` +
            `    manifest pristineSha256: ${pristineSha256}\n` +
            `    reversing the patch gives: ${pristine}`,
        );
      }
    } else if (current === pristineSha256) {
      const patched = roundTrip(readFileSync(filePath, "utf8"), {});
      if (patched && patched !== patchedSha256) {
        problems.push(
          `  ${relativePath} (installed pristine)\n` +
            `    manifest patchedSha256: ${patchedSha256}\n` +
            `    applying the patch gives: ${patched}`,
        );
      }
    } else {
      // Neither pin matches, so say WHICH side is wrong rather than guessing.
      // If the patch reverses cleanly out of this file back to the recorded
      // pristine, the copy on disk is the correct output for the current patch
      // and it is patchedSha256 that is stale. Otherwise the package itself is
      // out of step.
      let reversed = null;
      try {
        reversed = sha256(
          applyUnifiedFilePatch(readFileSync(filePath, "utf8"), patchText, relativePath, {
            reverse: true,
          }),
        );
      } catch {
        reversed = null;
      }
      problems.push(
        reversed === pristineSha256
          ? `  ${relativePath} (installed copy is correct for this patch)\n` +
              `    manifest patchedSha256: ${patchedSha256}\n` +
              `    actual patched output : ${current}`
          : `  ${relativePath}: installed copy matches neither pin (${current.slice(0, 16)}…).\n` +
              "    node_modules is out of step with the patch -- run `pnpm install`.",
      );
    }
    checked += 1;
  }

  return { problems, checked, skipped };
}

function main() {
  let patchSha256;
  try {
    patchSha256 = createHash("sha256").update(readFileSync(patchPath)).digest("hex");
  } catch (error) {
    fail([
      `  Could not read ${patchRelativePath}: ${error instanceof Error ? error.message : error}`,
    ]);
  }

  const lockText = readFileSync(path.join(packageRoot, lockRelativePath), "utf8");
  // patchedDependencies:
  //   '<name>@<version>':
  //     hash: <sha256>
  //     path: patches/<file>.patch
  const lockEntry = new RegExp(
    `hash:\\s*([a-f0-9]{64})\\s*\\n\\s*path:\\s*${patchRelativePath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*$`,
    "mu",
  ).exec(lockText);
  if (!lockEntry) {
    fail([`  No patchedDependencies entry in ${lockRelativePath} for ${patchRelativePath}.`]);
  }
  const lockSha256 = lockEntry[1];

  const mismatches = [];
  if (PI_CODING_AGENT_PATCH_SHA256 !== patchSha256) {
    mismatches.push(
      `  scripts/apply-pi-coding-agent-patch.mjs PI_CODING_AGENT_PATCH_SHA256: ${PI_CODING_AGENT_PATCH_SHA256}`,
    );
  }
  if (lockSha256 !== patchSha256) {
    mismatches.push(`  ${lockRelativePath} patchedDependencies hash:            ${lockSha256}`);
  }

  if (mismatches.length > 0) {
    fail([
      `  ${patchRelativePath}: ${patchSha256}`,
      ...mismatches,
      "",
      "  All three must hold the patch file's current SHA-256, landed in ONE commit.",
      "  Re-stamp the constant, then run `pnpm install --lockfile-only` for the lock hash.",
      "  The per-file target hashes are checked below and move in the same commit.",
    ]);
  }

  const patchText = readFileSync(patchPath, "utf8");
  const { problems, checked, skipped } = verifyTargetHashes(patchText);
  if (problems.length > 0) {
    fail([
      "  Per-file target hashes disagree with the patch payload:",
      "",
      ...problems,
      "",
      "  Re-stamp the offending pristine/patched pair in PI_CODING_AGENT_PATCH_TARGETS",
      "  (scripts/apply-pi-coding-agent-patch.mjs), in the SAME commit as the patch and",
      "  the three hashes above. Never loosen a hash to make installation pass:",
      `  see ${PI_CODING_AGENT_PATCH_CONTRACT}.`,
    ]);
  }

  const targetNote =
    skipped > 0 ? `${checked} target(s), ${skipped} need an install` : `${checked} targets`;
  console.log(`check-pi-patch-pins: ok (${patchSha256.slice(0, 16)}…, ${targetNote})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
