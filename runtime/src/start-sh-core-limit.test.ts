import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const startShPath = resolve(repoRoot, "..", "ops", "deploy", "start.sh");

async function readStartSh(): Promise<string> {
  return await readFile(startShPath, "utf8");
}

/**
 * The core-limit guard, sliced out of start.sh so this test and the script it
 * describes cannot drift apart: the fragment below is executed, not retyped.
 */
function coreLimitGuard(startSh: string): string {
  const open = startSh.indexOf('if [ "${PLAYER_ONE_ALLOW_CORE_DUMPS:-0}" = "1" ]; then');
  if (open === -1) {
    throw new Error("the core-limit guard is gone from start.sh");
  }
  const close = startSh.indexOf("\nfi", open);
  if (close === -1) {
    throw new Error("the core-limit guard is unterminated");
  }
  return startSh.slice(open, close + 3);
}

/**
 * Runs the guard in a real /bin/sh and reports what a GRANDCHILD sees, which is
 * the property that matters: the gateway, the managed browser and every
 * sandboxed exec are descendants, and a process cannot lower its children's
 * limits after they have forked.
 *
 * The fragment starts from `ulimit -c unlimited`, which is the state the
 * container actually boots in -- a dev host usually starts at 0 already, and
 * measuring against that would pass whether or not the guard did anything.
 */
async function limitSeenByGrandchild(env: Record<string, string>): Promise<string> {
  const startSh = await readStartSh();
  const script = ["ulimit -c unlimited", "log() { :; }", coreLimitGuard(startSh), 'sh -c "ulimit -c"'].join("\n");
  const { stdout } = await execFileAsync("/bin/sh", ["-c", script], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
  return stdout.trim();
}

/** Whether this host lets a shell raise its own core limit, as the image does. */
async function canStartUnlimited(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("/bin/sh", ["-c", "ulimit -c unlimited 2>/dev/null; ulimit -c"]);
    return stdout.trim() === "unlimited";
  } catch {
    return false;
  }
}

/**
 * The container ships with the core limit unlimited and core_pattern "core", so
 * a crash writes `core` into the crashing process's working directory -- for the
 * gateway's descendants, a customer workspace. A sweep of the Linode fleet on
 * 2026-09-19 found 28 dumps across 16 tenants holding 3.7 GB, mostly chromium
 * and chrome-headless-shell from the managed browser. Each was written by the
 * per-session sandbox uid at mode 0600, unreadable by the gateway, so each also
 * tripped a workspace-watcher EACCES at every boot.
 *
 * systemd installs never had this: mai's unit reports a core limit of 0 from
 * LimitCORE, which is why no bare-metal host has produced a dump. These tests
 * pin the container's equivalent.
 */
describe("ops/deploy/start.sh core limit", () => {
  it("leaves no core limit for a descendant to inherit", async () => {
    expect(await limitSeenByGrandchild({})).toBe("0");
  });

  it("stands aside for a deliberate debugging session", async ({ skip }) => {
    // Needs a host that can hold the container's starting state; without it the
    // assertion would read 0 either way and prove nothing.
    skip(!(await canStartUnlimited()), "this host cannot raise its own core limit");
    expect(await limitSeenByGrandchild({ PLAYER_ONE_ALLOW_CORE_DUMPS: "1" })).toBe("unlimited");
  });

  it("sets the limit before anything is spawned", async () => {
    // rlimits are inherited at fork, so a guard placed after the first spawn
    // would leave that subtree dumping. Assert the order, not just the presence.
    const startSh = await readStartSh();
    const guard = startSh.indexOf('if [ "${PLAYER_ONE_ALLOW_CORE_DUMPS:-0}" = "1" ]; then');
    const firstSpawn = startSh.search(/^\s*(su -s|setpriv|node |exec )/m);
    expect(guard).toBeGreaterThan(-1);
    expect(firstSpawn).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(firstSpawn);
  });
});
