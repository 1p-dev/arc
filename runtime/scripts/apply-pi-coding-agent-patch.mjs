#!/usr/bin/env node
/**
 * The pi patch driver: every pinned unified-diff patch this package needs at
 * runtime, applied to every installed copy, at postinstall time.
 *
 * The file name is narrower than the job. It stays because the npm `files`
 * list, both Dockerfiles, the host deploy script's staging step and
 * `scripts.postinstall` all name this path; PI_PATCH_MANIFEST below is the
 * authoritative list of what it applies.
 *
 * THE TWO-PLACE RULE. A patch that a production install needs lives in exactly
 * two places, and both are derived from ONE source of truth, the patch file
 * under patches/:
 *
 *   1. `pnpm.patchedDependencies` in package.json. pnpm applies it while
 *      installing, which covers the dev checkout and the Docker image (both
 *      install with `pnpm install --frozen-lockfile`).
 *   2. PI_PATCH_MANIFEST here, plus the patch file in `files`. npm knows
 *      nothing about pnpm patches, so bare-metal production installs get the
 *      patch only because this script applies it from postinstall.
 *
 * Miss half of it and the patch works everywhere a developer looks and
 * silently does not ship. `pnpm check:pi-patch-pins` now fails when the two
 * halves disagree, so the class cannot recur silently.
 *
 * No patched VALUE is ever restated in this repository's source. The patch file
 * carries it; this driver only applies the patch.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_ROOT = path.resolve(SCRIPT_DIR, "..");

export const PI_CODING_AGENT_VERSION = "0.82.0";
export const PI_CODING_AGENT_PATCH_PATH = "patches/@earendil-works__pi-coding-agent@0.82.0.patch"; // pii-ok: scoped package path
// PINNED (1 of 3). This same hash is also recorded in pnpm-lock.yaml under
// patchedDependencies, and it is the hash of the patch file itself. Editing the
// patch -- including a comment inside the patched payload -- changes it, and all
// three must be re-stamped in ONE commit. `pnpm check:pi-patch-pins` verifies
// them statically; without it npm fails closed at postinstall while pnpm fails
// OPEN, silently installing the previous patch.
export const PI_CODING_AGENT_PATCH_SHA256 = "a196410731541b2d351fb4fe9012d4dc469b1afb2bd0af372e0131b6e951f5da";
// The contract is documented in docs/technical/subsystems/coding-harness.md#pi-patch-contract;
// the patch payload's own marker comment keeps the old planning/ path until the
// next Pi upgrade re-stamps the patch.
export const PI_CODING_AGENT_PATCH_CONTRACT = "docs/technical/subsystems/coding-harness.md#pi-patch-contract";
export const PI_CODING_AGENT_PATCH_CONTRACT_URL =
  "https://github.com/1p-dev/arc/blob/main/docs/technical/subsystems/coding-harness.md#pi-patch-contract";

const PI_CODING_AGENT_INSTALL_ROOTS = [path.join("node_modules", "@earendil-works", "pi-coding-agent")];

export const PI_AI_VERSION = "0.82.0";
export const PI_AI_PATCH_PATH = "patches/@earendil-works__pi-ai@0.82.0.patch"; // pii-ok: scoped package path
// PINNED (1 of 3), exactly as the pi-coding-agent hash above: the same value is
// in pnpm-lock.yaml under patchedDependencies and is the hash of the patch file
// itself. `pnpm check:pi-patch-pins` verifies all three.
export const PI_AI_PATCH_SHA256 = "42c15c8f0d78fa0a203f1f08fd2ee5ac517e1d5bd574dd788f5ec3effeac9892";

// npm nests duplicate pi-ai copies under the other pi packages, and module
// resolution picks the NEAREST one, so a patch applied only to the top-level
// copy silently misses the copy pi-coding-agent actually loads. The same three
// paths are patched by scripts/patch-pi-ai-oauth-urls.mjs (see its piAiTargets)
// and for the same reason. A pnpm layout has only the top-level copy, so the
// nested paths simply do not exist there.
const PI_AI_INSTALL_ROOTS = [
  path.join("node_modules", "@earendil-works", "pi-ai"),
  path.join("node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai"),
  path.join("node_modules", "@earendil-works", "pi-agent-core", "node_modules", "@earendil-works", "pi-ai"),
];

// PINNED per file, like PI_CODING_AGENT_PATCH_TARGETS. The pristine hash is the
// registry's own 0.82.0 file (read from pnpm's content-addressable store, which
// holds the unpatched original); the patched hash is what this patch produces
// from it. src/agents/pi-ai-patch-delivery.test.ts reproduces both from a
// pristine package rather than from this tree.
export const PI_AI_PATCH_TARGETS = [
  {
    relativePath: "dist/api/bedrock-converse-stream.js",
    pristineSha256: "66d31ff2397f68b20452bfd4df60157c6e5fb52d15ad0e53b12904776e13d5e2",
    patchedSha256: "a7b02a732f13fdae7a1e631e0ec54a5950b77fb9da9038268be06adb54816140",
  },
];

export const JITI_VERSION = "2.7.0";
export const JITI_PATCH_PATH = "patches/jiti@2.7.0.patch"; // pii-ok: package patch path
// PINNED (1 of 3), like the two hashes above: pnpm-lock.yaml patchedDependencies
// records the same value, and it is the hash of the patch file itself.
export const JITI_PATCH_SHA256 = "d12f30d8f5cfdfa95e6af4f8ef91bf8ee8a319650cb93799bec424b2d879884d";

// jiti is a runtime dependency (the plugin loader loads TypeScript plugins with
// it), pinned EXACT in package.json: a bare-metal deploy installs without a
// lockfile, and a range would take a newer jiti that this driver then refuses,
// failing the deploy. It is also a dependency of pi-coding-agent, which pins
// the same version, so npm
// may nest a second copy there. The patch and why it exists: patches/jiti@2.7.0.patch.md. // pii-ok: patch note path
const JITI_INSTALL_ROOTS = [
  path.join("node_modules", "jiti"),
  path.join("node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "jiti"),
];

// PINNED per file: the registry's own jiti 2.7.0 dist/jiti.cjs (npm pack), and
// what the patch makes of it. src/plugins/jiti-patch.test.ts checks both.
export const JITI_PATCH_TARGETS = [
  {
    relativePath: "dist/jiti.cjs",
    pristineSha256: "a0b3b8d5e06a0519c66b62179e29200533057920f6f11370546e979dacd24c49",
    patchedSha256: "475e95c5fbf47e577eb8b58779085a28524607c4a955a327c1c7440b7ff9a1e0",
  },
];

// PINNED per file, and NOT covered by check:pi-patch-pins -- verifying these
// needs the patch applied to a pristine package, which this installer does. If
// you change the patch payload, the patched hash of every file that hunk touches
// moves with it; run the installer and it reports the actual value. A doc-path
// rewrite inside the dist/core/sdk.js hunk invalidated that entry on 2026-08-14.
export const PI_CODING_AGENT_PATCH_TARGETS = [
  {
    relativePath: "package.json",
    pristineSha256: "031b6774e3c212780dce1ac1a4b78a186d385b7878dca1897b45bd557ac68492",
    patchedSha256: "405026bf90e9b2056a0da44c7787b09aacaf0cf6f46944c1eb7a837a89399da6",
  },
  {
    relativePath: "dist/index.js",
    pristineSha256: "1cfea77589bc0c0e01cddaf9dcc9b54e7400ade07246d56b208cfcd7db7d5376",
    patchedSha256: "20e608b3b91d84e0903da5c2a7e688a3303bc34c8882f76d1217afab037bad03",
  },
  {
    relativePath: "dist/index.d.ts",
    pristineSha256: "967766f90a201482a15178959770409e03298da32f5ed17b3f7659010fe73471",
    patchedSha256: "67defe450bdd0da355c7889e1c384e03ade5f709c3368da374f22ac6eb843b3e",
  },
  {
    relativePath: "dist/core/sdk.js",
    pristineSha256: "f6e72f33f44c708249c8d74931d816c36fe27175f7fa1639cba0a3d988592821",
    patchedSha256: "498009fe79f5f9f4ecc5440ea702addc09b32b863cb8fcf3b46d3f993e5438bf",
  },
  {
    relativePath: "dist/core/sdk.d.ts",
    pristineSha256: "b191c43d39aee7b38ad822ed1e895ee9800d8ecd932b768c073ce50f59afadac",
    patchedSha256: "a9a74f86159a3b66b51829a82c204140c6c09865858076f752d9cbffde4d853c",
  },
  {
    relativePath: "dist/core/agent-session.js",
    pristineSha256: "dcc738a40b23c337a788422d370154299633a4770687190da3d05aa210f68968",
    patchedSha256: "720034597b10f9cc5a7f651f5b3a82ae0a1f09e77ec6e6b88def8a6821f3f332",
  },
  {
    relativePath: "dist/core/agent-session.d.ts",
    pristineSha256: "4ab4df46f07f2a13dc3e289c1926432acae7e6df8acfa2b13699c799d6876b47",
    patchedSha256: "495b3759cadf89a02ed34c46791a8084c24c53ccbb1a5a683edc913c3bb98bca",
  },
  {
    relativePath: "dist/core/model-runtime.js",
    pristineSha256: "e9b24f9de85311877275f88a409bd9448f2ef31453e896cf97a06b5152dc47fc",
    patchedSha256: "cc06c02951643b4b654d6c721fbea7fb3eda076b03e6dc9ac89d659b7d397a6e",
  },
  {
    relativePath: "dist/core/model-runtime.d.ts",
    pristineSha256: "03a9ef9ca08c01abd97767695265ac53c2927dece2e218b1ceadaecaf66fa0ab",
    patchedSha256: "715ef8341fc850b91d9d4ba537fa5ac454e5f86fb4e9695347411515337f9b24",
  },
  {
    relativePath: "dist/core/model-resolver.js",
    pristineSha256: "7993571c58798935c4bdc443b422a06d87ebc6c7e83c49ff20c226edc964e8b2",
    patchedSha256: "4f660dfe13d631f1fefa868ead50702efdf218ede1a56f2853c0fd0acba2fe19",
  },
  {
    relativePath: "dist/core/provider-composer.js",
    pristineSha256: "701c7afc53dd7f08b300f2d2ca07ab18c19e3682b09d04cba38a981c66241fbe",
    patchedSha256: "b283b653ca25626692a0fad71946ce516a8cfdedeb5ae602f42a80405ab3ef29",
  },
  {
    relativePath: "dist/core/provider-composer.d.ts",
    pristineSha256: "e9b7caed4d8953ecdec6d198e1d9de40d0c427306136e1d1704aa8b2c31512ef",
    patchedSha256: "db28f8f1035e9a63e446756af272e7e2a1cd710eae919e3adef183a54071c0d8",
  },
  {
    relativePath: "dist/core/resource-loader.js",
    pristineSha256: "48a4e43ccfa435b2504e7689bdc15644a2118cdc6d14b9631b5bde83dfb900de",
    patchedSha256: "e147004fd2fecc2ee03d44e60d34ec3fbc5337a87e5df97cb88bae281452c3a2",
  },
  {
    relativePath: "dist/core/extensions/loader.js",
    pristineSha256: "5ebc2b2d8e13e0d90d6279d34e016b6f441208af9e73f3d4e75975376eb8987c",
    patchedSha256: "a53181bcaee0127f24a52838dd6ba0b14857acc7df350d672b78a37693b038e1",
  },
  {
    relativePath: "dist/core/extensions/runner.js",
    pristineSha256: "05a9e39f5c1109d168e4b9327a7858243b77ea3bbe836961549e67d282b5a231",
    patchedSha256: "4a88082ce9462ce78db7fc3b6bfa0c160060a72be2477303633e68d72b3e3084",
  },
  {
    relativePath: "dist/core/extensions/runner.d.ts",
    pristineSha256: "b7878c503c0d4ef7a9ad878775b67a7e99ee8e56005d55e973c8aad4ca116b10",
    patchedSha256: "a6a415075efc233737474ca8754b385d2aa13346d8764e3374856ce814315d6e",
  },
  {
    relativePath: "dist/core/compaction/compaction.js",
    pristineSha256: "fcb12f1eb4d38578978e1a8e3e382a3fccfd5e0ccf87bc86979a9a8d9c145c7b",
    patchedSha256: "2ced73857f8936a089b350fe57fea08ba4554da042b95a86cb650a24ec70e36e",
  },
  {
    relativePath: "dist/core/tools/read.js",
    pristineSha256: "be07edcb5d6cc42ba88e9b95a3c6e643e450ec6260f30a838fc3500b829eb748",
    patchedSha256: "0308052022ebef50f57403bf5f3cfdd57db48b888fdbb942f9133600f1d6ee77",
  },
  {
    relativePath: "dist/core/tools/write.js",
    pristineSha256: "09d3a785886a3bedf5df1bbe4440c43a8704fae2fb1a468d108a45fe5f9e9c27",
    patchedSha256: "c5803dfcbaae94e7a3e745269c321054904b1cc03773ef633486698c561e3036",
  },
  {
    relativePath: "dist/core/tools/edit.js",
    pristineSha256: "d56ecd6da6d28dc25a332a32bfc6222f33c36513357a20faf890239b8e9d95ea",
    patchedSha256: "00e68354630a360b846ff1d521569348c866610691b50c7612098dd19b54a0e9",
  },
  {
    relativePath: "dist/core/tools/headless.js",
    pristineSha256: null,
    patchedSha256: "93f985cdeb190ed0e390965dd1b290715eaad421053fbe06080ba2e738f461d0",
  },
  {
    relativePath: "dist/core/tools/headless.d.ts",
    pristineSha256: null,
    patchedSha256: "bc968fa0b192d2f55ac00116f320ad5c5a02a0abb1bfa7b49de81f8cd8e43650",
  },
  {
    relativePath: "dist/core/session-manager.js",
    pristineSha256: "12206d93e2a8637af5f20883e3f59a70b86c0718fac6224e3411cbbb0e27f718",
    patchedSha256: "f7b3b3ca9f86308c2c47610ca041acbe6e3e76b0cadd9750b0d56216b7aa3b5d",
  },
];

/**
 * Every pinned patch, the packages it applies to, and where those packages land.
 *
 * `downstreamWriters` names the OTHER postinstall stages that rewrite the same
 * dist files after this driver runs. Where there are none, a target is decided
 * purely by its pinned whole-file hash. Where there are, a second run in the
 * same tree legitimately sees a file matching neither pin, and the state is
 * decided from the patch hunks instead; see prepareTarget.
 *
 * `productionInstalled` records whether an npm install of the PUBLISHED package
 * installs this dependency, which is what decides whether the patch needs a
 * production path at all. It is not taken on trust: check-pi-patch-pins.mjs
 * recomputes it from the lockfile's own dependency graph and fails when the
 * declaration and the graph disagree.
 */
export const PI_PATCH_MANIFEST = [
  {
    id: "pi-coding-agent",
    packageName: "@earendil-works/pi-coding-agent",
    version: PI_CODING_AGENT_VERSION,
    patchPath: PI_CODING_AGENT_PATCH_PATH,
    patchSha256: PI_CODING_AGENT_PATCH_SHA256,
    installRoots: PI_CODING_AGENT_INSTALL_ROOTS,
    targets: PI_CODING_AGENT_PATCH_TARGETS,
    downstreamWriters: [],
    productionInstalled: true,
  },
  {
    id: "pi-ai",
    packageName: "@earendil-works/pi-ai",
    version: PI_AI_VERSION,
    patchPath: PI_AI_PATCH_PATH,
    patchSha256: PI_AI_PATCH_SHA256,
    installRoots: PI_AI_INSTALL_ROOTS,
    targets: PI_AI_PATCH_TARGETS,
    downstreamWriters: ["scripts/patch-pi-ai-oauth-urls.mjs"],
    productionInstalled: true,
  },
  {
    id: "jiti",
    packageName: "jiti",
    version: JITI_VERSION,
    patchPath: JITI_PATCH_PATH,
    patchSha256: JITI_PATCH_SHA256,
    installRoots: JITI_INSTALL_ROOTS,
    targets: JITI_PATCH_TARGETS,
    downstreamWriters: [],
    productionInstalled: true,
  },
];

/**
 * Patched dependencies that deliberately have NO production path, with the
 * reason. `pnpm check:pi-patch-pins` requires every entry here to be absent
 * from the published package's production dependency graph, so a package that
 * later becomes a real dependency cannot sit here unnoticed.
 */
export const PNPM_ONLY_PATCHED_DEPENDENCIES = [
  {
    lockKey: "@whiskeysockets/baileys@7.0.0-rc14",
    reason:
      "a dependency of the extensions/whatsapp workspace only. It is absent from an npm install of the published package (verified on mai: node_modules/@whiskeysockets does not exist), and the Docker image installs with `pnpm install --frozen-lockfile`, where pnpm applies the patch itself.",
  },
];

export const PI_PATCH_DRIVER_SCRIPT = "scripts/apply-pi-coding-agent-patch.mjs";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function splitTextLines(value) {
  const normalized = value.replaceAll("\r\n", "\n");
  if (normalized.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  const hasTrailingNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (hasTrailingNewline) {
    lines.pop();
  }
  return { lines, hasTrailingNewline };
}

function parseHunks(patchText, targetPath) {
  const { lines } = splitTextLines(patchText);
  const marker = `diff --git a/${targetPath} b/${targetPath}`;
  const sectionStart = lines.indexOf(marker);
  if (sectionStart < 0) {
    throw new Error(`Pi patch does not contain ${targetPath}.`);
  }

  const sectionEnd = lines.findIndex((line, index) => index > sectionStart && line.startsWith("diff --git "));
  const section = lines.slice(sectionStart + 1, sectionEnd < 0 ? lines.length : sectionEnd);
  const hunks = [];
  let oldHasTrailingNewline = section.includes("--- /dev/null") ? false : undefined;
  let newHasTrailingNewline = section.includes("+++ /dev/null") ? false : undefined;

  for (let index = 0; index < section.length; index += 1) {
    const header = section[index];
    if (!header.startsWith("@@")) {
      continue;
    }
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
    if (!match) {
      throw new Error(`Unsupported unified-diff hunk header for ${targetPath}: ${header}`);
    }

    const hunk = {
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
      lines: [],
    };

    for (index += 1; index < section.length; index += 1) {
      const line = section[index];
      if (line.startsWith("@@")) {
        index -= 1;
        break;
      }
      if (line.startsWith("diff --git ")) {
        index -= 1;
        break;
      }
      if (line === "\\ No newline at end of file") {
        const previous = hunk.lines.at(-1)?.[0];
        if (previous === "-") {
          oldHasTrailingNewline = false;
          newHasTrailingNewline ??= true;
        } else if (previous === "+") {
          newHasTrailingNewline = false;
          oldHasTrailingNewline ??= true;
        } else if (previous === " ") {
          oldHasTrailingNewline = false;
          newHasTrailingNewline = false;
        } else {
          throw new Error(`Malformed no-newline marker for ${targetPath}.`);
        }
        continue;
      }
      if (![" ", "+", "-"].includes(line[0])) {
        throw new Error(`Unsupported unified-diff line for ${targetPath}: ${line}`);
      }
      hunk.lines.push(line);
    }

    const oldCount = hunk.lines.filter((line) => line[0] !== "+").length;
    const newCount = hunk.lines.filter((line) => line[0] !== "-").length;
    if (oldCount !== hunk.oldCount || newCount !== hunk.newCount) {
      throw new Error(
        `Pi patch hunk count mismatch for ${targetPath}: expected ${hunk.oldCount}/${hunk.newCount}, got ${oldCount}/${newCount}.`,
      );
    }
    hunks.push(hunk);
  }

  if (hunks.length === 0) {
    throw new Error(`Pi patch contains no hunks for ${targetPath}.`);
  }
  if (oldHasTrailingNewline === false && newHasTrailingNewline === undefined) {
    newHasTrailingNewline = true;
  }
  if (newHasTrailingNewline === false && oldHasTrailingNewline === undefined) {
    oldHasTrailingNewline = true;
  }
  if (section.includes("--- /dev/null") && newHasTrailingNewline === undefined) {
    newHasTrailingNewline = true;
  }
  return { hunks, oldHasTrailingNewline, newHasTrailingNewline };
}

export function applyUnifiedFilePatch(sourceText, patchText, targetPath, options = {}) {
  const reverse = options.reverse === true;
  const source = splitTextLines(sourceText);
  const output = [];
  let sourceIndex = 0;
  const parsed = parseHunks(patchText, targetPath);

  for (const hunk of parsed.hunks) {
    const hunkCoordinate = reverse ? hunk.newStart : hunk.oldStart;
    const hunkCount = reverse ? hunk.newCount : hunk.oldCount;
    const hunkStart = hunkCoordinate === 0 && hunkCount === 0 ? 0 : hunkCoordinate - 1;
    if (hunkStart < sourceIndex || hunkStart > source.lines.length) {
      throw new Error(`Pi patch hunk starts outside ${targetPath}.`);
    }
    output.push(...source.lines.slice(sourceIndex, hunkStart));
    sourceIndex = hunkStart;

    for (const rawLine of hunk.lines) {
      let operation = rawLine[0];
      if (reverse) {
        operation = operation === "+" ? "-" : operation === "-" ? "+" : operation;
      }
      const expected = rawLine.slice(1);
      if (operation === " " || operation === "-") {
        const actual = source.lines[sourceIndex];
        if (actual !== expected) {
          throw new Error(`Pi patch context mismatch in ${targetPath} at source line ${sourceIndex + 1}.`);
        }
        sourceIndex += 1;
      }
      if (operation === " " || operation === "+") {
        output.push(expected);
      }
    }
  }

  output.push(...source.lines.slice(sourceIndex));
  const targetHasTrailingNewline = reverse ? parsed.oldHasTrailingNewline : parsed.newHasTrailingNewline;
  const preserveTrailingNewline = targetHasTrailingNewline ?? source.hasTrailingNewline;
  return output.join("\n") + (output.length > 0 && preserveTrailingNewline ? "\n" : "");
}

function removeFileIfPresent(targetPath) {
  try {
    if (existsSync(targetPath)) {
      unlinkSync(targetPath);
    }
  } catch {
    // Cleanup is best-effort. A retained backup is inert and safer than masking
    // a successfully applied or restored runtime patch.
  }
}

function replacePreparedTargets(prepared, options) {
  const transactionId = `${process.pid}-${randomUUID()}`;
  const replaceFile =
    options.replaceFile ??
    ((sourcePath, targetPath, _targetIndex, isNewFile) => {
      if (isNewFile) {
        linkSync(sourcePath, targetPath);
        unlinkSync(sourcePath);
        return;
      }
      renameSync(sourcePath, targetPath);
    });
  const entries = prepared.map((target, index) => ({
    ...target,
    index,
    isNewFile: target.pristineSha256 === null,
    replacementAttempted: false,
    installed: false,
    temporaryPath: `${target.targetPath}.player-one-patch-${transactionId}.new`,
    backupPath: `${target.targetPath}.player-one-patch-${transactionId}.bak`,
    failedPath: `${target.targetPath}.player-one-patch-${transactionId}.failed`,
  }));

  try {
    for (const entry of entries) {
      if (entry.isNewFile && existsSync(entry.targetPath)) {
        throw new Error(`New Pi patch target appeared during installation: ${entry.relativePath}.`);
      }
      writeFileSync(entry.temporaryPath, entry.content, {
        encoding: "utf8",
        flag: "wx",
        mode: entry.isNewFile ? 0o644 : statSync(entry.targetPath).mode,
      });
      const temporarySha256 = sha256(readFileSync(entry.temporaryPath));
      if (temporarySha256 !== entry.expectedSha256) {
        throw new Error(
          `Prepared ${entry.relativePath} produced SHA-256 ${temporarySha256}; expected ${entry.expectedSha256}.`,
        );
      }
    }

    for (const entry of entries) {
      if (!entry.isNewFile) {
        renameSync(entry.targetPath, entry.backupPath);
      }
      if (entry.isNewFile && existsSync(entry.targetPath)) {
        throw new Error(`New Pi patch target appeared during installation: ${entry.relativePath}.`);
      }
      entry.replacementAttempted = true;
      replaceFile(entry.temporaryPath, entry.targetPath, entry.index, entry.isNewFile);
      entry.installed = true;
    }
    for (const entry of entries) {
      const actualSha256 = sha256(readFileSync(entry.targetPath));
      if (actualSha256 !== entry.expectedSha256) {
        throw new Error(`Pi patch verification failed for ${entry.relativePath}: got ${actualSha256}.`);
      }
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const entry of entries.toReversed()) {
      if (entry.isNewFile) {
        if (!entry.replacementAttempted) {
          continue;
        }
        try {
          if (existsSync(entry.targetPath)) {
            const actualSha256 = sha256(readFileSync(entry.targetPath));
            if (actualSha256 !== entry.expectedSha256) {
              throw new Error(
                `refusing to remove SHA-256 ${actualSha256}; expected this transaction's ${entry.expectedSha256}`,
                { cause: error },
              );
            }
            renameSync(entry.targetPath, entry.failedPath);
            removeFileIfPresent(entry.failedPath);
          }
          if (existsSync(entry.targetPath)) {
            throw new Error("new target still exists after rollback", { cause: error });
          }
        } catch (rollbackError) {
          rollbackErrors.push(
            new Error(
              `Could not remove ${entry.relativePath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
            ),
          );
        }
        continue;
      }
      if (!existsSync(entry.backupPath)) {
        continue;
      }
      try {
        if (existsSync(entry.targetPath)) {
          renameSync(entry.targetPath, entry.failedPath);
        }
        renameSync(entry.backupPath, entry.targetPath);
        const restoredSha256 = sha256(readFileSync(entry.targetPath));
        if (restoredSha256 !== entry.originalSha256) {
          throw new Error(`restored SHA-256 ${restoredSha256}; expected ${entry.originalSha256}`, { cause: error });
        }
        removeFileIfPresent(entry.failedPath);
      } catch (rollbackError) {
        rollbackErrors.push(
          new Error(
            `Could not restore ${entry.relativePath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
          ),
        );
      }
    }
    for (const entry of entries) {
      removeFileIfPresent(entry.temporaryPath);
    }
    if (rollbackErrors.length > 0) {
      // oxlint-disable-next-line preserve-caught-error -- the AggregateError already carries `cause` and both errors.
      throw new AggregateError(
        [error, ...rollbackErrors],
        "Pi patch failed and its original files could not be restored completely.",
        { cause: error },
      );
    }
    throw error;
  }

  for (const entry of entries) {
    removeFileIfPresent(entry.temporaryPath);
    removeFileIfPresent(entry.backupPath);
    removeFileIfPresent(entry.failedPath);
  }
}

function assertPatchManifestMatches(patchText, targets) {
  const patchTargets = [...patchText.matchAll(/^diff --git a\/(.+) b\/(.+)$/gmu)].map(([, oldPath, newPath]) => {
    if (oldPath !== newPath) {
      throw new Error(`Pi patch renames are unsupported: ${oldPath} -> ${newPath}.`);
    }
    return oldPath;
  });
  const manifestTargets = targets.map((target) => target.relativePath);
  if (
    patchTargets.length !== manifestTargets.length ||
    new Set(patchTargets).size !== patchTargets.length ||
    patchTargets.some((target) => !manifestTargets.includes(target))
  ) {
    throw new Error("Pi patch targets do not exactly match this entry's pinned targets.");
  }
}

/** Apply the patch in one direction, or report that it does not line up. */
function tryApply(sourceText, patchText, relativePath, options) {
  try {
    return applyUnifiedFilePatch(sourceText, patchText, relativePath, options);
  } catch {
    return null;
  }
}

/**
 * Decide what state one target file is in, and what to write.
 *
 * The pinned whole-file hashes decide it outright, which is the only state a
 * fresh install is ever in. A tree where a LATER postinstall stage has already
 * rewritten the same file is the exception: the deploy runs postinstall and
 * then runs the same two scripts again, so on that second pass pi-ai's
 * dist/api/anthropic-messages.js carries this patch plus the string rewrites
 * and sentinels from scripts/patch-pi-ai-oauth-urls.mjs, and it matches neither
 * pin. That is not drift, and refusing there would fail every deploy.
 *
 * For an entry that declares such writers, the hunks decide instead: the patch
 * reverses cleanly out of a file only if its post-image is present, and applies
 * cleanly to a file only if its pre-image is present. Exactly one direction may
 * work. Neither (or both) is real drift and still fails closed.
 */
function prepareTarget(entry, piRoot, target, patchText) {
  const targetPath = path.join(piRoot, target.relativePath);
  const targetExists = existsSync(targetPath);

  if (target.pristineSha256 === null) {
    if (!targetExists) {
      const content = applyUnifiedFilePatch("", patchText, target.relativePath);
      const patchedSha256 = sha256(content);
      if (patchedSha256 !== target.patchedSha256) {
        throw new Error(
          `Patched ${target.relativePath} produced SHA-256 ${patchedSha256}; expected ${target.patchedSha256}.`,
        );
      }
      return {
        ...target,
        targetPath,
        state: "pristine",
        decidedBy: "pin",
        originalSha256: null,
        expectedSha256: target.patchedSha256,
        content,
      };
    }
    const currentSha256 = sha256(readFileSync(targetPath));
    if (currentSha256 === target.patchedSha256) {
      return {
        ...target,
        targetPath,
        state: "patched",
        decidedBy: "pin",
        originalSha256: currentSha256,
        expectedSha256: currentSha256,
        content: undefined,
      };
    }
    throw new Error(
      `Refusing to patch drifted ${target.relativePath}; SHA-256 ${currentSha256} is not the pinned patched file and the pristine target must be absent.`,
    );
  }

  if (!targetExists) {
    throw new Error(`Required Pi patch target is missing at ${targetPath}.`);
  }
  const current = readFileSync(targetPath);
  const currentSha256 = sha256(current);
  if (currentSha256 === target.patchedSha256) {
    return {
      ...target,
      targetPath,
      state: "patched",
      decidedBy: "pin",
      originalSha256: currentSha256,
      expectedSha256: currentSha256,
      content: undefined,
    };
  }
  if (currentSha256 === target.pristineSha256) {
    const content = applyUnifiedFilePatch(current.toString("utf8"), patchText, target.relativePath);
    const patchedSha256 = sha256(content);
    if (patchedSha256 !== target.patchedSha256) {
      throw new Error(
        `Patched ${target.relativePath} produced SHA-256 ${patchedSha256}; expected ${target.patchedSha256}.`,
      );
    }
    return {
      ...target,
      targetPath,
      state: "pristine",
      decidedBy: "pin",
      originalSha256: currentSha256,
      expectedSha256: patchedSha256,
      content,
    };
  }

  if (entry.downstreamWriters.length > 0) {
    const currentText = current.toString("utf8");
    const forward = tryApply(currentText, patchText, target.relativePath, {});
    const reverse = tryApply(currentText, patchText, target.relativePath, { reverse: true });
    if (reverse !== null && forward === null) {
      return {
        ...target,
        targetPath,
        state: "patched",
        decidedBy: "hunks",
        originalSha256: currentSha256,
        expectedSha256: currentSha256,
        content: undefined,
      };
    }
    if (forward !== null && reverse === null) {
      return {
        ...target,
        targetPath,
        state: "pristine",
        decidedBy: "hunks",
        originalSha256: currentSha256,
        expectedSha256: sha256(forward),
        content: forward,
      };
    }
  }

  throw new Error(
    `Refusing to patch drifted ${target.relativePath}; SHA-256 ${currentSha256} is neither the pinned pristine nor patched file.`,
  );
}

function applyEntryAtRoot(packageRoot, entry, installRoot, patchText, options) {
  const piRoot = path.join(packageRoot, installRoot);
  const packageJsonPath = path.join(piRoot, "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  if (packageJson.version !== entry.version) {
    throw new Error(
      `Refusing to patch ${entry.packageName} ${String(packageJson.version)} at ${installRoot}; expected ${entry.version}.`,
    );
  }

  const prepared = entry.targets.map((target) => prepareTarget(entry, piRoot, target, patchText));
  const states = new Set(prepared.map((target) => target.state));
  if (states.size > 1) {
    throw new Error(`Refusing to continue from a partially patched ${entry.packageName} package.`);
  }
  const decidedBy = prepared.some((target) => target.decidedBy === "hunks") ? "hunks" : "pin";
  if (states.has("patched")) {
    return {
      status: "already-patched",
      decidedBy,
      installRoot,
      files: prepared.map((target) => target.targetPath),
    };
  }

  replacePreparedTargets(prepared, options);
  return {
    status: "applied",
    decidedBy,
    installRoot,
    files: prepared.map((target) => target.targetPath),
  };
}

/**
 * Apply one manifest entry to EVERY installed copy of its package.
 *
 * At least one copy must exist, and every copy that exists must end up patched.
 * A nested duplicate that missed is as broken as a missing top-level patch,
 * because module resolution picks the nearest copy.
 */
function applyPiPatchEntryImpl(packageRoot, entry, options) {
  const patchPath = path.join(packageRoot, entry.patchPath);
  if (!existsSync(patchPath)) {
    throw new Error(
      `Required Pi patch is missing at ${patchPath}. It must be listed in package.json "files" and staged beside the runtime.`,
    );
  }
  const patchContent = readFileSync(patchPath);
  const patchSha256 = sha256(patchContent);
  if (patchSha256 !== entry.patchSha256) {
    throw new Error(`Refusing to apply Pi patch with SHA-256 ${patchSha256}; expected ${entry.patchSha256}.`);
  }
  const patchText = patchContent.toString("utf8");
  assertPatchManifestMatches(patchText, entry.targets);

  const present = entry.installRoots.filter((installRoot) =>
    existsSync(path.join(packageRoot, installRoot, "package.json")),
  );
  if (present.length === 0) {
    throw new Error(
      `Required Pi package is missing at ${path.join(packageRoot, entry.installRoots[0], "package.json")}.`,
    );
  }

  const roots = present.map((installRoot) => applyEntryAtRoot(packageRoot, entry, installRoot, patchText, options));
  return {
    id: entry.id,
    status: roots.every((root) => root.status === "already-patched") ? "already-patched" : "applied",
    roots,
    files: roots.flatMap((root) => root.files),
  };
}

function decorate(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(PI_CODING_AGENT_PATCH_CONTRACT)) {
    return error;
  }
  return new Error(`${message} See ${PI_CODING_AGENT_PATCH_CONTRACT} (${PI_CODING_AGENT_PATCH_CONTRACT_URL}).`, {
    cause: error,
  });
}

export function applyPiPatchEntry(entry, packageRoot = DEFAULT_PACKAGE_ROOT, options = {}) {
  try {
    return applyPiPatchEntryImpl(packageRoot, entry, options);
  } catch (error) {
    throw decorate(error);
  }
}

/** Every manifest entry, in order. */
export function applyPiPatches(packageRoot = DEFAULT_PACKAGE_ROOT, options = {}) {
  return PI_PATCH_MANIFEST.map((entry) => applyPiPatchEntry(entry, packageRoot, options));
}

/**
 * The pi-coding-agent entry alone, kept as its own export because the delivery
 * suite drives it directly against throwaway fixture trees.
 */
export function applyPiCodingAgentPatch(packageRoot = DEFAULT_PACKAGE_ROOT, options = {}) {
  const entry = PI_PATCH_MANIFEST.find((candidate) => candidate.id === "pi-coding-agent");
  const result = applyPiPatchEntry(entry, packageRoot, options);
  return { status: result.status, files: result.files };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    for (const result of applyPiPatches()) {
      const roots = result.roots
        .map((root) => `${root.installRoot}=${root.status}${root.decidedBy === "hunks" ? " (by hunks)" : ""}`)
        .join(", ");
      console.log(`patch-pi: ${result.id}: ${result.status} [${roots}]`);
    }
  } catch (error) {
    console.error(`patch-pi: FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
