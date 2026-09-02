#!/usr/bin/env node
// Install the v4 test flows into a target workspace's flows/ directory.
//
// The flows live in planning/runtime/test-flows/ (versioned alongside
// the runtime spec). This script copies them into a workspace so the
// operator can compile and run them from /manage/flows.
//
// Usage:
//   node platform-tests/test-flows-bootstrap/install.mjs --workspace <id>
//   node platform-tests/test-flows-bootstrap/install.mjs --workspace-path <abs-path>
//
// The first form looks up the workspace's localPath in the plugin DB
// (~/.openclaw/openclaw.sqlite). The second takes the workspace's
// localPath directly.
//
// After install, the operator opens /manage/flows → Library, sees the
// four test-* rows, and asks main to compile each one ("compile
// test-operator-approval"). The compiler skill picks up the
// FLOW.md + bindings.json + bindings.smoke.json and produces the
// artifact. Then the operator can hit "Run" any time to verify the
// system end-to-end.

import { readdirSync, statSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const TEST_FLOWS_DIR = resolve(HERE, "..", "..", "planning", "runtime", "test-flows");

function parseArgs(argv) {
  const out = { workspace: null, workspacePath: null, sshHost: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workspace") out.workspace = argv[++i];
    else if (a === "--workspace-path") out.workspacePath = argv[++i];
    else if (a === "--ssh-host") out.sshHost = argv[++i];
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
      "  Local:",
      "    node platform-tests/test-flows-bootstrap/install.mjs --workspace <id>",
      "    node platform-tests/test-flows-bootstrap/install.mjs --workspace-path <abs-path>",
      "",
      "  Remote (over SSH, no local DB lookup):",
      "    node platform-tests/test-flows-bootstrap/install.mjs \\",
      "      --ssh-host <operator-email> \\",
      "      --workspace-path /home/operator/.openclaw/workspaces/main",
      "",
      "    The workspace path is interpreted on the remote host. Files are",
      "    copied via scp -r. Requires ssh agent / key auth set up for the",
      "    target host.",
      "",
      "After install, ask main to compile each test-* flow from chat. Then",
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

  if (!existsSync(TEST_FLOWS_DIR)) {
    throw new Error(`test-flows source not found: ${TEST_FLOWS_DIR}`);
  }

  const flowDirs = readdirSync(TEST_FLOWS_DIR).filter((name) => name.startsWith("test-"));
  if (flowDirs.length === 0) {
    throw new Error(`no test-* directories under ${TEST_FLOWS_DIR}`);
  }

  if (args.sshHost) {
    return installRemote(args, flowDirs);
  }

  // Local install path.
  const workspacePath = await resolveWorkspacePath(args);
  const flowsRoot = join(workspacePath, "flows");
  mkdirSync(flowsRoot, { recursive: true });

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
      `  2. Ask main to compile each: "compile test-operator-approval", etc.\n` +
      `  3. After compile, hit "Run" on any test flow to fire it.\n`,
  );
}

async function installRemote(args, flowDirs) {
  // SSH/scp path: the workspace path is interpreted on the remote host;
  // we don't try to validate it locally. scp creates intermediate dirs
  // when given the -r flag.
  if (!args.workspacePath) {
    throw new Error("--ssh-host requires --workspace-path (the absolute workspace path on the remote host)");
  }

  // Detect Git-Bash / MSYS POSIX-path mangling: a `/home/...` arg gets
  // converted to `C:/Program Files/Git/home/...` before Node sees it,
  // which scp then writes to a literal `~/C:/Program Files/Git/home/...`
  // dir on the remote. Caught this exact bug end-to-end on Windows
  // 2026-05-15 — files landed in the wrong place silently.
  if (/^[A-Z]:[/\\]Program Files[/\\]Git[/\\]/i.test(args.workspacePath)) {
    throw new Error(
      "workspace-path looks MSYS-mangled (Git Bash converted a POSIX `/home/...` arg into a Windows path). " +
        "Detected: " + args.workspacePath + "\n" +
        "Workarounds:\n" +
        "  1. Use a double-leading-slash to bypass MSYS conversion:\n" +
        "       --workspace-path //home/operator/.openclaw/workspaces/main\n" +
        "  2. Set MSYS_NO_PATHCONV=1 in the shell before running:\n" +
        "       MSYS_NO_PATHCONV=1 node platform-tests/test-flows-bootstrap/install.mjs ...\n" +
        "  3. Run from a non-Git-Bash shell (PowerShell, cmd) — those don't mangle args.",
    );
  }

  const { spawnSync } = await import("node:child_process");
  const remoteFlowsRoot = `${args.workspacePath.replace(/\/+$/, "")}/flows`;

  // Ensure the remote flows/ dir exists.
  const mk = spawnSync("ssh", [args.sshHost, `mkdir -p ${shellQuote(remoteFlowsRoot)}`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (mk.status !== 0) {
    throw new Error(`failed to mkdir remote flows dir: ssh exited ${mk.status}`);
  }

  // scp -r each test-flow dir up. Could batch into one scp call (faster),
  // but per-flow gives clean per-flow status lines.
  let totalFiles = 0;
  for (const flowDir of flowDirs) {
    const src = join(TEST_FLOWS_DIR, flowDir);
    const dest = `${args.sshHost}:${remoteFlowsRoot}/`;
    const result = spawnSync("scp", ["-r", src, dest], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    if (result.status !== 0) {
      throw new Error(`scp failed for ${flowDir}: exit ${result.status}`);
    }
    const filesCopied = readdirSync(src).filter((f) => statSync(join(src, f)).isFile()).length;
    totalFiles += filesCopied;
    process.stdout.write(`installed ${flowDir} → ${args.sshHost}:${remoteFlowsRoot}/${flowDir} (${filesCopied} files)\n`);
  }

  process.stdout.write(
    `\nInstalled ${flowDirs.length} test flows (${totalFiles} files) into ${args.sshHost}:${remoteFlowsRoot}\n` +
      `\nNext steps:\n` +
      `  1. Open /manage/flows → Library tab on the remote gateway.\n` +
      `  2. Ask main to compile each: "compile test-operator-approval", etc.\n` +
      `  3. After compile, hit "Run" on any test flow to fire it.\n`,
  );
}

// Minimal POSIX-shell quoting for paths with spaces / metacharacters.
// Used only on the path argument we hand to ssh/scp commands.
function shellQuote(s) {
  if (/^[A-Za-z0-9_./@:-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

main().catch((err) => {
  process.stderr.write(`install failed: ${err?.message ?? err}\n`);
  process.exit(1);
});
