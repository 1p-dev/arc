/**
 * One LibreOffice run (soffice-run.ts): a throwaway profile that runs no macro
 * and fetches nothing, a bare environment, and a deadline that takes the whole
 * process group and settles only once it is gone.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TimeoutError } from "../../infra/timeout.js";
import { runSoffice, seedSofficeProfile, sofficeEnv } from "./soffice-run.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "soffice-run-")));

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function script(name: string, body: string): string {
  const target = path.join(root, name);
  fs.writeFileSync(target, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(target, 0o755);
  return target;
}

function workDir(): string {
  return fs.mkdtempSync(path.join(root, "work-"));
}

/**
 * True while `pid` is a live process. A killed process the kernel has not yet
 * reaped still answers `kill(pid, 0)`, and one reparented to a container's PID 1
 * may never be reaped (the CI runner has no init): that is a zombie, which has
 * run nothing since it died. So a zombie counts as gone.
 */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z /.test(fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8"));
  } catch {
    return true;
  }
}

/** SIGKILL to a group reaches each member in turn, so the straggler may be a moment behind the leader. */
async function waitUntilGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (isRunning(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(isRunning(pid)).toBe(false);
}

describe("seedSofficeProfile", () => {
  it("writes a profile that runs no macro and sends every fetch to a closed local port", async () => {
    const profile = path.join(workDir(), "lo-profile");
    await seedSofficeProfile(profile);
    const settings = fs.readFileSync(path.join(profile, "user", "registrymodifications.xcu"), "utf8");
    expect(settings).toContain('oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value>');
    expect(settings).toContain('oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value>');
    expect(settings).toContain('oor:name="ooInetProxyType" oor:op="fuse"><value>2</value>');
    expect(settings).toContain('oor:name="ooInetHTTPSProxyPort" oor:op="fuse"><value>9</value>');
  });
});

describe("runSoffice", () => {
  it("hands LibreOffice a bare environment: no runtime token, home in the work directory, the dead proxy", async () => {
    const cwd = workDir();
    const out = path.join(root, "env.txt");
    const previous = process.env.PLAYER_ONE_GATEWAY_TOKEN;
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "must-not-leak"; // secret-scan-ok: test fixture
    try {
      await runSoffice(script("print-env", `env > ${out}`), [], { timeoutMs: 10_000, cwd });
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
      } else {
        process.env.PLAYER_ONE_GATEWAY_TOKEN = previous;
      }
    }
    const env = fs.readFileSync(out, "utf8");
    expect(env).not.toContain("must-not-leak");
    expect(env).toContain(`HOME=${cwd}`);
    expect(env).toContain(`https_proxy=${sofficeEnv(cwd).https_proxy}`);
  });

  it("kills the whole process group at the deadline and settles only once the run has exited", async () => {
    const pids = path.join(root, "pids.txt");
    const slow = script("slow", `sleep 30 &\necho $! >> ${pids}\necho $$ >> ${pids}\nwait`);
    const started = Date.now();
    const error = await runSoffice(slow, [], { timeoutMs: 300, cwd: workDir() }).catch((caught: unknown) => caught);
    expect(TimeoutError.is(error)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    const recorded = fs.readFileSync(pids, "utf8").trim().split("\n").map(Number);
    expect(recorded).toHaveLength(2);
    for (const pid of recorded) {
      await waitUntilGone(pid);
    }
  });

  it("rejects a run that exits with an error", async () => {
    await expect(runSoffice(script("fails", "exit 3"), [], { timeoutMs: 10_000, cwd: workDir() })).rejects.toThrow(
      "LibreOffice exited with code 3",
    );
  });
});
