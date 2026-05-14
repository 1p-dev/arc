#!/usr/bin/env node
// Install the v4 test flows into a target workspace's flows/ directory.
//
// The flows live in planning/runtime-v4/test-flows/ (versioned alongside
// the runtime spec). This script copies them into a workspace so the
// operator can compile and run them from /manage/flows.
//
// Usage:
//   node tests/test-flows-bootstrap/install.mjs --workspace <id>
//   node tests/test-flows-bootstrap/install.mjs --workspace-path <abs-path>
//
// The first form looks up the workspace's localPath in the plugin DB
// (~/.openclaw/openclaw.sqlite). The second takes the workspace's
// localPath directly.
//
// After install, the operator opens /manage/flows → Library, sees the
// four _test-* rows, and asks main to compile each one ("compile
// _test-operator-approval"). The compiler skill picks up the
// FLOW.md + bindings.json + bindings.smoke.json and produces the
// artifact. Then the operator can hit "Run" any time to verify the
// system end-to-end.

import { readdirSync, statSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const TEST_FLOWS_DIR = resolve(HERE, "..", "..", "planning", "runtime-v4", "test-flows");

function parseArgs(argv) {
  const out = { workspace: null, workspacePath: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workspace") out.workspace = argv[++i];
    else if (a === "--workspace-path") out.workspacePath = argv[++i];
    else if (a === "--help" || a === "-h") {
      printUsageAndExit(0);
    }
  }
  return out;
}

function printUsageAndExit(code) {
  process.stderr.write(
    [
      "Install v4 test flows into a workspace.",
      "",
      "Usage:",
      "  node tests/test-flows-bootstrap/install.mjs --workspace <id>",
      "  node tests/test-flows-bootstrap/install.mjs --workspace-path <abs-path>",
      "",
      "After install, ask main to compile each _test-* flow from chat. Then",
      "fire them from /manage/flows → Library to verify end-to-end behaviour.",
      "",
    ].join("\n"),
  );
  process.exit(code);
}

async function resolveWorkspacePath(args) {
  if (args.workspacePath) {
    const p = resolve(args.workspacePath);
    if (!existsSync(p)) {
      throw new Error(`workspace path does not exist: ${p}`);
    }
    return p;
  }
  if (!args.workspace) {
    printUsageAndExit(2);
  }
  // Look up localPath in the plugin DB. Use better-sqlite3 if available;
  // fall back to a simple json sidecar lookup at ~/.openclaw/workspaces.json
  // (unlikely but harmless).
  const dbPath = process.env.OPENCLAW_DB_PATH
    || join(homedir(), ".openclaw", "openclaw.sqlite");
  if (!existsSync(dbPath)) {
    throw new Error(
      `--workspace ${args.workspace} given but plugin DB not found at ${dbPath}. ` +
        `Either run the gateway once to create it, or pass --workspace-path explicitly.`,
    );
  }
  // Prefer better-sqlite3 if installed.
  let DatabaseCtor;
  try {
    const mod = await import("better-sqlite3");
    DatabaseCtor = mod.default;
  } catch {
    throw new Error(
      "better-sqlite3 is not installed in this runtime. Install it (npm i better-sqlite3) " +
        "or pass --workspace-path explicitly.",
    );
  }
  const db = new DatabaseCtor(dbPath, { readonly: true });
  try {
    const row = db
      .prepare("SELECT localPath FROM workspaces WHERE id = ?")
      .get(args.workspace);
    if (!row?.localPath) {
      throw new Error(`workspace ${args.workspace} has no localPath in the plugin DB`);
    }
    return resolve(row.localPath);
  } finally {
    db.close();
  }
}

function copyFlowDir(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  let copied = 0;
  for (const entry of readdirSync(srcDir)) {
    const src = join(srcDir, entry);
    const dest = join(destDir, entry);
    const st = statSync(src);
    if (st.isFile()) {
      copyFileSync(src, dest);
      copied++;
    }
  }
  return copied;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const workspacePath = await resolveWorkspacePath(args);

  if (!existsSync(TEST_FLOWS_DIR)) {
    throw new Error(`test-flows source not found: ${TEST_FLOWS_DIR}`);
  }

  const flowsRoot = join(workspacePath, "flows");
  mkdirSync(flowsRoot, { recursive: true });

  const flowDirs = readdirSync(TEST_FLOWS_DIR).filter((name) => name.startsWith("_test-"));
  if (flowDirs.length === 0) {
    throw new Error(`no _test-* directories under ${TEST_FLOWS_DIR}`);
  }

  let totalFiles = 0;
  for (const flowDir of flowDirs) {
    const src = join(TEST_FLOWS_DIR, flowDir);
    const dest = join(flowsRoot, flowDir);
    const filesCopied = copyFlowDir(src, dest);
    totalFiles += filesCopied;
    process.stdout.write(`installed ${flowDir} → ${dest} (${filesCopied} files)\n`);
  }

  process.stdout.write(
    `\nInstalled ${flowDirs.length} test flows (${totalFiles} files) into ${flowsRoot}\n` +
      `\nNext steps:\n` +
      `  1. Open /manage/flows → Library tab.\n` +
      `  2. Ask main to compile each: "compile _test-operator-approval", etc.\n` +
      `  3. After compile, hit "Run" on any test flow to fire it.\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`install failed: ${err?.message ?? err}\n`);
  process.exit(1);
});
