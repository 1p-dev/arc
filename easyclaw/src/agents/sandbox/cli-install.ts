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
  // In production this module is bundled into the plugin's dist/index.cjs and
  // the script sits beside it (plugin/scripts/build.mjs copies it there), so
  // the first candidate is the one that fires on every deploy.
  //
  // Unbundled -- dev, jiti, vitest -- `dir` is this file's own directory in the
  // GATEWAY source tree, and the script still lives in the plugin package. The
  // old fallback was a fixed `../../scripts` walk that was correct only while
  // this file lived at `plugin/src/`: after the move to the gateway it resolved
  // to nothing, and the function answered null, which the caller reports as the
  // silent "unavailable". So search upward for the script instead of counting
  // directories -- the answer stays right wherever this module ends up.
  const candidates = [path.join(dir, "sandbox-agent.sh")];
  let cursor = dir;
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(path.join(cursor, "plugin", "scripts", "sandbox-agent.sh"));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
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
/**
 * Test seam. The two things that make this module untestable as written are
 * both absolute facts about the host: where the CLI goes, and that installing
 * it means invoking `sudo`. Both default to exactly what boot does, so this is
 * an injection point and not a behaviour change -- and it is what lets the
 * no-sudo-when-current guarantee below be a test rather than a comment.
 */
export type SandboxCliDeps = {
  targetPath?: string;
  install?: (bundled: string, target: string) => Promise<void>;
};

export async function ensureSandboxCliCurrent(
  log?: Logger,
  deps: SandboxCliDeps = {},
): Promise<string> {
  if (process.platform !== "linux") return "unavailable";
  const bundled = await bundledCliPath();
  if (!bundled) return "unavailable";

  const target = deps.targetPath ?? CLI_TARGET;
  const [want, have] = await Promise.all([sha256(bundled), sha256(target)]);
  if (!want) return "unavailable";
  // The overwhelmingly common case, and always true in a freshly built
  // container: return BEFORE any sudo is attempted.
  if (have === want) return "current";

  const install =
    deps.install ??
    (async (from: string, to: string) => {
      await execFile("sudo", ["-n", "install", "-m", "755", "-o", "root", "-g", "root", from, to], {
        timeout: 15_000,
      });
    });

  try {
    await install(bundled, target);
    log?.info(
      `sandbox-cli: ${have ? "updated" : "installed"} ${target} from the plugin bundle (${want.slice(0, 12)})`,
    );
    return "installed";
  } catch (err) {
    // Only worth a warning when the host copy is genuinely stale/missing --
    // provisioning would use (or hard-fail on) the old one.
    log?.warn(
      `sandbox-cli: ${target} is ${have ? "stale" : "missing"} and self-install failed (no non-interactive sudo?): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return "failed";
  }
}
