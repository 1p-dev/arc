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
// It cannot verify the per-file pristine/patched hashes in
// PI_CODING_AGENT_PATCH_TARGETS -- those need the patch applied to a pristine
// package, which the installer already does. If you change the patch payload,
// re-stamp those too; the installer will tell you the actual value.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PI_CODING_AGENT_PATCH_SHA256 } from "./apply-pi-coding-agent-patch.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const patchRelativePath = "patches/@earendil-works__pi-coding-agent@0.82.0.patch";
const lockRelativePath = "pnpm-lock.yaml";

function fail(lines) {
  console.error(`check-pi-patch-pins: FAILED\n${lines.join("\n")}`);
  process.exit(1);
}

const patchPath = path.join(packageRoot, patchRelativePath);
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
    "  Re-stamp the constant, then run `pnpm install --lockfile-only` for the lock",
    "  hash, then run the installer to confirm the per-file target hashes still match.",
  ]);
}

console.log(`check-pi-patch-pins: ok (${patchSha256.slice(0, 16)}…)`);
