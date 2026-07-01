/**
 * Boot-time self-install of the sandbox-agent CLI.
 *
 * The CLI (`plugin/scripts/sandbox-agent.sh`) must live at
 * /usr/local/bin/sandbox-agent on every host that provisions sandboxed agents
 * (agent-create.ts hard-fails without it). Containers get it baked by the
 * Dockerfile, but bare-metal hosts had NO delivery path -- mai's copy sat
 * 2.5 months stale (minting sandbox keys into /root) and host.example.com never had one.
 *
 * The build ships the script inside dist/ (build.mjs), so it now travels with
 * every deploy like any other platform file. This module reconciles the host:
 * sha256-compare the bundled copy against /usr/local/bin and, when missing or
 * different, `sudo -n install` it. Hash-equal (the overwhelmingly common case,
 * and always true in freshly-built containers) is a silent no-op before any
 * sudo is attempted. Best-effort: a host where the gateway user lacks
 * non-interactive sudo (hardened container) logs a warning only when the copy
 * is actually stale -- never fails boot.
 */
import { execFile as execFileCb } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { promisify } from "util";

const execFile = promisify(execFileCb);

const CLI_TARGET = "/usr/local/bin/sandbox-agent";

type Logger = { info: (m: string) => void; warn: (m: string) => void };

/** Resolve the bundled CLI: next to the dist bundle, or the repo source when
 *  running unbundled (dev/jiti). */
async function bundledCliPath(): Promise<string | null> {
  const dir = import.meta.dirname ?? __dirname;
  const candidates = [
    path.join(dir, "sandbox-agent.sh"), // dist/index.cjs -> dist/sandbox-agent.sh
    path.join(dir, "..", "..", "scripts", "sandbox-agent.sh"), // src/... -> plugin/scripts/
  ];
  for (const p of candidates) {
    try {
      await fs.access(p);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

async function sha256(file: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await fs.readFile(file)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Ensure /usr/local/bin/sandbox-agent matches the CLI this build ships.
 * Returns "current" | "installed" | "unavailable" (no bundled copy /
 * non-linux) | "failed" (stale but could not install).
 */
export async function ensureSandboxCliCurrent(log?: Logger): Promise<string> {
  if (process.platform !== "linux") return "unavailable";
  const bundled = await bundledCliPath();
  if (!bundled) return "unavailable";

  const [want, have] = await Promise.all([sha256(bundled), sha256(CLI_TARGET)]);
  if (!want) return "unavailable";
  if (have === want) return "current";

  try {
    await execFile(
      "sudo",
      ["-n", "install", "-m", "755", "-o", "root", "-g", "root", bundled, CLI_TARGET],
      { timeout: 15_000 },
    );
    log?.info(
      `sandbox-cli: ${have ? "updated" : "installed"} ${CLI_TARGET} from the plugin bundle (${want.slice(0, 12)})`,
    );
    return "installed";
  } catch (err) {
    // Only worth a warning when the host copy is genuinely stale/missing --
    // provisioning would use (or hard-fail on) the old one.
    log?.warn(
      `sandbox-cli: ${CLI_TARGET} is ${have ? "stale" : "missing"} and self-install failed (no non-interactive sudo?): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return "failed";
  }
}
