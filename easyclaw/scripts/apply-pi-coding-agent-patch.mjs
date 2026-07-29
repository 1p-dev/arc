#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_ROOT = path.resolve(SCRIPT_DIR, "..");

export const PI_CODING_AGENT_VERSION = "0.82.0";
export const PI_CODING_AGENT_PATCH_PATH = "patches/@earendil-works__pi-coding-agent@0.82.0.patch"; // pii-ok: scoped package path
export const PI_CODING_AGENT_PATCH_SHA256 =
  "58737058aba1b16fcccef879235ccccc38a464465f247426f8f199ba3331a0a5";

const PI_PACKAGE_PATH = path.join("node_modules", "@earendil-works", "pi-coding-agent");

export const PI_MODEL_RUNTIME_TARGETS = [
  {
    relativePath: "dist/core/model-runtime.js",
    pristineSha256: "e9b24f9de85311877275f88a409bd9448f2ef31453e896cf97a06b5152dc47fc",
    patchedSha256: "4cddc23506be07a874bad4f951d86a5a5373924d2749b5df36f59d1c0bbb8b0e",
  },
  {
    relativePath: "dist/core/model-runtime.d.ts",
    pristineSha256: "03a9ef9ca08c01abd97767695265ac53c2927dece2e218b1ceadaecaf66fa0ab",
    patchedSha256: "f2c001736e0f0611546b5bf61267b23b849d77872ce1d702f24f4cf967233384",
  },
];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function splitTextLines(value) {
  const normalized = value.replaceAll("\r\n", "\n");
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

  const sectionEnd = lines.findIndex(
    (line, index) => index > sectionStart && line.startsWith("diff --git "),
  );
  const section = lines.slice(sectionStart + 1, sectionEnd < 0 ? lines.length : sectionEnd);
  const hunks = [];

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
  return hunks;
}

export function applyUnifiedFilePatch(sourceText, patchText, targetPath, options = {}) {
  const reverse = options.reverse === true;
  const source = splitTextLines(sourceText);
  const output = [];
  let sourceIndex = 0;

  for (const hunk of parseHunks(patchText, targetPath)) {
    const hunkStart = (reverse ? hunk.newStart : hunk.oldStart) - 1;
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
          throw new Error(
            `Pi patch context mismatch in ${targetPath} at source line ${sourceIndex + 1}.`,
          );
        }
        sourceIndex += 1;
      }
      if (operation === " " || operation === "+") {
        output.push(expected);
      }
    }
  }

  output.push(...source.lines.slice(sourceIndex));
  return output.join("\n") + (source.hasTrailingNewline ? "\n" : "");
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
    ((sourcePath, targetPath) => {
      renameSync(sourcePath, targetPath);
    });
  const entries = prepared.map((target, index) => ({
    ...target,
    index,
    temporaryPath: `${target.targetPath}.easy-patch-${transactionId}.new`,
    backupPath: `${target.targetPath}.easy-patch-${transactionId}.bak`,
    failedPath: `${target.targetPath}.easy-patch-${transactionId}.failed`,
  }));

  try {
    for (const entry of entries) {
      writeFileSync(entry.temporaryPath, entry.content, {
        encoding: "utf8",
        flag: "wx",
        mode: statSync(entry.targetPath).mode,
      });
      const temporarySha256 = sha256(readFileSync(entry.temporaryPath));
      if (temporarySha256 !== entry.patchedSha256) {
        throw new Error(
          `Prepared ${entry.relativePath} produced SHA-256 ${temporarySha256}; expected ${entry.patchedSha256}.`,
        );
      }
    }

    for (const entry of entries) {
      renameSync(entry.targetPath, entry.backupPath);
      replaceFile(entry.temporaryPath, entry.targetPath, entry.index);
    }
    for (const entry of entries) {
      const actualSha256 = sha256(readFileSync(entry.targetPath));
      if (actualSha256 !== entry.patchedSha256) {
        throw new Error(
          `Pi patch verification failed for ${entry.relativePath}: got ${actualSha256}.`,
        );
      }
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const entry of entries.toReversed()) {
      if (!existsSync(entry.backupPath)) {
        continue;
      }
      try {
        if (existsSync(entry.targetPath)) {
          renameSync(entry.targetPath, entry.failedPath);
        }
        renameSync(entry.backupPath, entry.targetPath);
        const restoredSha256 = sha256(readFileSync(entry.targetPath));
        if (restoredSha256 !== entry.pristineSha256) {
          throw new Error(`restored SHA-256 ${restoredSha256}; expected ${entry.pristineSha256}`);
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
      throw new AggregateError(
        [error, ...rollbackErrors],
        "Pi patch failed and its original files could not be restored completely.",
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

export function applyPiCodingAgentPatch(packageRoot = DEFAULT_PACKAGE_ROOT, options = {}) {
  const piRoot = path.join(packageRoot, PI_PACKAGE_PATH);
  const packageJsonPath = path.join(piRoot, "package.json");
  const patchPath = path.join(packageRoot, PI_CODING_AGENT_PATCH_PATH);

  if (!existsSync(packageJsonPath)) {
    throw new Error(`Required Pi package is missing at ${packageJsonPath}.`);
  }
  if (!existsSync(patchPath)) {
    throw new Error(`Required Pi patch is missing at ${patchPath}.`);
  }

  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  if (packageJson.version !== PI_CODING_AGENT_VERSION) {
    throw new Error(
      `Refusing to patch @earendil-works/pi-coding-agent ${String(packageJson.version)}; expected ${PI_CODING_AGENT_VERSION}.`,
    );
  }

  const patchContent = readFileSync(patchPath);
  const patchSha256 = sha256(patchContent);
  if (patchSha256 !== PI_CODING_AGENT_PATCH_SHA256) {
    throw new Error(
      `Refusing to apply Pi patch with SHA-256 ${patchSha256}; expected ${PI_CODING_AGENT_PATCH_SHA256}.`,
    );
  }
  const patchText = patchContent.toString("utf8");
  const prepared = PI_MODEL_RUNTIME_TARGETS.map((target) => {
    const targetPath = path.join(piRoot, target.relativePath);
    if (!existsSync(targetPath)) {
      throw new Error(`Required Pi patch target is missing at ${targetPath}.`);
    }
    const current = readFileSync(targetPath);
    const currentSha256 = sha256(current);
    if (currentSha256 === target.patchedSha256) {
      return { ...target, targetPath, state: "patched", content: undefined };
    }
    if (currentSha256 !== target.pristineSha256) {
      throw new Error(
        `Refusing to patch drifted ${target.relativePath}; SHA-256 ${currentSha256} is neither the pinned pristine nor patched file.`,
      );
    }
    const content = applyUnifiedFilePatch(current.toString("utf8"), patchText, target.relativePath);
    const patchedSha256 = sha256(content);
    if (patchedSha256 !== target.patchedSha256) {
      throw new Error(
        `Patched ${target.relativePath} produced SHA-256 ${patchedSha256}; expected ${target.patchedSha256}.`,
      );
    }
    return { ...target, targetPath, state: "pristine", content };
  });

  const states = new Set(prepared.map((target) => target.state));
  if (states.size > 1) {
    throw new Error("Refusing to continue from a partially patched Pi ModelRuntime.");
  }
  if (states.has("patched")) {
    return { status: "already-patched", files: prepared.map((target) => target.targetPath) };
  }

  replacePreparedTargets(prepared, options);
  return { status: "applied", files: prepared.map((target) => target.targetPath) };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const result = applyPiCodingAgentPatch();
    console.log(`patch-pi-coding-agent: ${result.status}`);
  } catch (error) {
    console.error(
      `patch-pi-coding-agent: FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
