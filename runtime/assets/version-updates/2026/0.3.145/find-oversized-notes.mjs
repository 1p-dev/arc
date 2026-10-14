#!/usr/bin/env node

// Read-only discovery helper for the 0.3.145 NOTES.md cleanup.
// It walks the instance roots and reads file metadata only, never note bodies.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const DEFAULT_THRESHOLD_BYTES = 4 * 1024;
const DEFAULT_SUMMARISE_ABOVE_BYTES = 20 * 1024;

function usage() {
  return `usage:
  node find-oversized-notes.mjs [options]
  node find-oversized-notes.mjs --self-test

Read-only options:
  --player-one-dir <path>           Instance .1p directory from the system prompt. Repeatable.
  --state-dir <path>              State directory from the system prompt. Repeatable.
  --threshold-bytes <count>       Report files above this size. Default: 4096.
  --summarise-above-bytes <count> Mark files above this size for summarise_file. Default: 20480.
  --self-test                     Test discovery against temporary fixtures.

Pass the authoritative instance paths injected into the agent's system prompt. The helper does not
guess paths from its isolated shell environment.
It recursively finds every regular file named exactly NOTES.md. It never reads or changes file contents.`;
}

function positiveInteger(value, option) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${option} must be a positive integer`);
  }
  return parsed;
}

function requireValue(argv, index, option) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${option} requires a value`);
  }
  return value;
}

function parseArguments(argv) {
  const options = {
    playerOneDirs: [],
    stateDirs: [],
    thresholdBytes: DEFAULT_THRESHOLD_BYTES,
    summariseAboveBytes: DEFAULT_SUMMARISE_ABOVE_BYTES,
    selfTest: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--player-one-dir") {
      options.playerOneDirs.push(requireValue(argv, index, argument));
      index += 1;
    } else if (argument === "--state-dir") {
      options.stateDirs.push(requireValue(argv, index, argument));
      index += 1;
    } else if (argument === "--threshold-bytes") {
      options.thresholdBytes = positiveInteger(requireValue(argv, index, argument), argument);
      index += 1;
    } else if (argument === "--summarise-above-bytes") {
      options.summariseAboveBytes = positiveInteger(requireValue(argv, index, argument), argument);
      index += 1;
    } else if (argument === "--self-test") {
      options.selfTest = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }

  options.playerOneDirs = [...new Set(options.playerOneDirs.map((entry) => path.resolve(entry)))];
  options.stateDirs = [...new Set(options.stateDirs.map((entry) => path.resolve(entry)))];

  if (
    !options.help &&
    !options.selfTest &&
    (options.playerOneDirs.length === 0 || options.stateDirs.length === 0)
  ) {
    throw new Error(
      "pass --player-one-dir and --state-dir using the authoritative paths in the system prompt",
    );
  }
  if (options.summariseAboveBytes <= options.thresholdBytes) {
    throw new Error("--summarise-above-bytes must be greater than --threshold-bytes");
  }
  return options;
}

function discover(options, fsModule = fs, pathModule = path, cryptoModule = crypto) {
  const errors = [];
  const notes = [];
  const seenDirectories = new Set();
  const seenFiles = new Set();
  const skippedProtectedDirectories = new Set();
  const protectedDirectories = new Set(
    options.stateDirs.map((stateDir) => pathModule.resolve(stateDir, "runtime-principals")),
  );
  let directoriesChecked = 0;
  let filesChecked = 0;
  let notesFiles = 0;
  let notesBytes = 0;

  function recordError(candidate, error) {
    if (error?.code === "ENOENT") return;
    errors.push({ path: candidate, error: error?.code ?? "unknown_error" });
  }

  function walk(directory, root) {
    const resolvedDirectory = pathModule.resolve(directory);
    if (protectedDirectories.has(resolvedDirectory)) {
      skippedProtectedDirectories.add(resolvedDirectory);
      return;
    }

    let directoryStat;
    let realDirectory;
    try {
      directoryStat = fsModule.lstatSync(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return;
      realDirectory = fsModule.realpathSync(directory);
    } catch (error) {
      recordError(directory, error);
      return;
    }
    if (seenDirectories.has(realDirectory)) return;
    seenDirectories.add(realDirectory);
    directoriesChecked += 1;

    let entries;
    try {
      entries = fsModule.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      recordError(directory, error);
      return;
    }

    for (const entry of entries) {
      const candidate = pathModule.join(directory, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(candidate, root);
        continue;
      }
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      filesChecked += 1;
      if (entry.name !== "NOTES.md") continue;

      try {
        const stat = fsModule.lstatSync(candidate);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const fileKey = `${stat.dev}:${stat.ino}`;
        if (seenFiles.has(fileKey)) continue;
        seenFiles.add(fileKey);
        notesFiles += 1;
        notesBytes += stat.size;
        if (stat.size <= options.thresholdBytes) continue;

        const absolutePath = pathModule.resolve(candidate);
        notes.push({
          id: cryptoModule.createHash("sha256").update(absolutePath).digest("hex").slice(0, 16),
          root,
          parent: pathModule.basename(pathModule.dirname(absolutePath)),
          path: absolutePath,
          bytes: stat.size,
          review: stat.size > options.summariseAboveBytes ? "summarise_file" : "direct",
        });
      } catch (error) {
        recordError(candidate, error);
      }
    }
  }

  const roots = [...new Set([...options.playerOneDirs, ...options.stateDirs])];
  for (const root of roots) walk(root, root);

  notes.sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path));
  const direct = notes.filter((entry) => entry.review === "direct").length;

  return {
    status: errors.length ? "partial" : "complete",
    readOnly: true,
    contentsRead: false,
    thresholdBytes: options.thresholdBytes,
    summariseAboveBytes: options.summariseAboveBytes,
    roots,
    counts: {
      directoriesChecked,
      filesChecked,
      notesFiles,
      notesBytes,
      oversized: notes.length,
      directReview: direct,
      summariseFileReview: notes.length - direct,
      protectedDirectoriesSkipped: skippedProtectedDirectories.size,
      errors: errors.length,
    },
    notes,
    errors,
  };
}

function writeFixture(root, relativePath, bytes) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.alloc(bytes, "x"));
  return target;
}

function runSelfTest() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "notes-discovery-"));
  try {
    const playerOneDir = path.join(fixture, ".1p");
    const stateDir = path.join(fixture, "state");
    writeFixture(playerOneDir, "NOTES.md", 4096);
    writeFixture(playerOneDir, "custom-skills/shared/NOTES.md", 4097);
    writeFixture(playerOneDir, "workspaces/main/skills/note-only/NOTES.md", 20480);
    writeFixture(playerOneDir, "workspaces/main/unusual/deep/NOTES.md", 20481);
    writeFixture(playerOneDir, "exports/old-copy/NOTES.md", 5000);
    writeFixture(stateDir, "projects/project-a/skill-data/project-note/NOTES.md", 6000);
    writeFixture(stateDir, "projects/project-a/skill-data/project-note/notes.md", 9000);
    writeFixture(stateDir, "runtime-principals/homes/isolated/NOTES.md", 30000);

    const result = discover({
      playerOneDirs: [playerOneDir],
      stateDirs: [stateDir, playerOneDir],
      thresholdBytes: 4096,
      summariseAboveBytes: 20480,
    });

    assert.equal(result.status, "complete");
    assert.equal(result.contentsRead, false);
    assert.equal(result.counts.notesFiles, 6);
    assert.equal(result.counts.oversized, 5);
    assert.equal(result.counts.directReview, 4);
    assert.equal(result.counts.summariseFileReview, 1);
    assert.equal(result.counts.protectedDirectoriesSkipped, 1);
    assert.deepEqual(
      result.notes
        .map((entry) => `${path.basename(path.dirname(entry.path))}:${entry.review}`)
        .sort(),
      [
        "deep:summarise_file",
        "note-only:direct",
        "old-copy:direct",
        "project-note:direct",
        "shared:direct",
      ],
    );
    assert.equal(
      result.notes.some((entry) => entry.path.endsWith("/notes.md")),
      false,
    );
    console.log(JSON.stringify({ status: "passed", tests: 10 }, null, 2));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      return;
    }
    if (options.selfTest) {
      runSelfTest();
      return;
    }
    const result = discover(options);
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "partial") process.exitCode = 2;
  } catch (error) {
    console.error(
      JSON.stringify(
        { status: "error", error: error instanceof Error ? error.message : String(error) },
        null,
        2,
      ),
    );
    process.exitCode = 2;
  }
}

main();
