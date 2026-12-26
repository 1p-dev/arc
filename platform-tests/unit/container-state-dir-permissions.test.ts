import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function extractShellFunction(scriptText: string, fnName: string): string {
  const lines = scriptText.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${fnName}() {`));
  if (start === -1) {
    throw new Error(`Function ${fnName} not found`);
  }
  const end = lines.findIndex((line, index) => index > start && line === "}");
  if (end === -1) {
    throw new Error(`Closing brace for ${fnName} not found`);
  }
  return lines.slice(start, end + 1).join("\n");
}

describe("container state directory permissions", () => {
  it("sets mode 700 on /data/state and guards player-one-tools.sh for sandbox uids in Dockerfile", () => {
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("chmod 700 /home/node /data/state");
    expect(dockerfile).toContain('[ "$(id -u)" -lt 20000 ] || return 0');
  });

  it("tightens state directory, sensitive subdirs, and state files while preserving tools and skipping symlinks", () => {
    const startSh = fs.readFileSync(path.join(REPO_ROOT, "deploy", "start.sh"), "utf8");
    const fnBody = extractShellFunction(startSh, "secure_state_dir_permissions");

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "state-dir-perms-"));
    try {
      const stateDir = path.join(tmpRoot, "state");
      const outsideTarget = path.join(tmpRoot, "outside.txt");
      fs.mkdirSync(stateDir, { mode: 0o755 });
      fs.mkdirSync(path.join(stateDir, "tools"), { mode: 0o775 });
      fs.chmodSync(path.join(stateDir, "tools"), 0o775);
      fs.mkdirSync(path.join(stateDir, "gws"), { mode: 0o755 });
      fs.mkdirSync(path.join(stateDir, "service-credentials"), { mode: 0o755 });
      fs.mkdirSync(path.join(stateDir, "devices"), { mode: 0o755 });
      fs.writeFileSync(path.join(stateDir, "1p.json"), "{}", { mode: 0o644 });
      fs.writeFileSync(path.join(stateDir, "sessions.db"), "", { mode: 0o644 });
      fs.writeFileSync(path.join(stateDir, "vault.db"), "", { mode: 0o644 });
      fs.writeFileSync(outsideTarget, "external", { mode: 0o644 });
      fs.symlinkSync(outsideTarget, path.join(stateDir, ".env"));

      execFileSync("/bin/sh", ["-eu", "-c", `${fnBody}\nsecure_state_dir_permissions "$1"`, "_", stateDir], {
        stdio: "pipe",
      });

      expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(stateDir, "gws")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(stateDir, "service-credentials")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(stateDir, "devices")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(stateDir, "1p.json")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(stateDir, "sessions.db")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(stateDir, "vault.db")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(stateDir, "tools")).mode & 0o777).toBe(0o775);
      expect(fs.statSync(outsideTarget).mode & 0o777).toBe(0o644);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
