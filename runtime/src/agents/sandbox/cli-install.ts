/**
 * Boot-time self-install of the sandbox-agent CLI.
 *
 * The CLI (`runtime/scripts/sandbox-agent.sh`) must live at
 * /usr/local/bin/sandbox-agent on every host that provisions sandboxed agents
 * (agent-create.ts hard-fails without it). Containers get it baked by the
 * Dockerfile; bare-metal hosts have no other delivery path, so this module is
 * the whole of it: sha256-compare the copy this build ships against the one on
 * the host and, when they differ, `sudo -n` a new one into place.
 *
 * The shipped copy is `dist/sandbox-agent.sh`, put there by
 * `scripts/copy-sandbox-cli.ts` and required by release-check. It used to ride
 * in the plugin bundle, and when the plugin retired nothing took the job over:
 * the resolver found nothing, this function answered "unavailable", and it
 * answered it in silence. mai ran an Aug-19 CLI under a 2026-09 runtime for
 * weeks with no line anywhere saying the reconcile had given up (#669
 * follow-up). So every outcome now logs exactly one line -- current, installed,
 * updated, or unavailable with the reason -- because a silent no-op and a
 * working reconcile look identical in a journal.
 *
 * Best-effort throughout: a host where the runtime user lacks non-interactive
 * sudo (hardened container) warns and carries on. Nothing here fails boot.
 */
import { execFile as execFileCb } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { promisify } from "util";

const execFile = promisify(execFileCb);

const CLI_TARGET = "/usr/local/bin/sandbox-agent";
const CLI_NAME = "sandbox-agent.sh";

type Logger = { info: (m: string) => void; warn: (m: string) => void };

/**
 * Find the copy this build ships, and remember where it looked.
 *
 * In a built runtime `dir` is the package's own `dist/`, and the script sits
 * beside the chunk this module compiles into -- that is the candidate that
 * fires on every deploy. Unbundled (dev, jiti, vitest) `dir` is this file's
 * directory in the runtime source tree and the script is at
 * `<checkout>/runtime/scripts/`, so the search walks upward for a checkout
 * rather than counting directories: a fixed relative rung was correct only
 * while this file lived in `plugin/src`, and after that move it quietly
 * resolved to nothing. The rung named the plugin package until 2026-09-03,
 * when the helper pair moved into runtime/scripts.
 */
async function resolveShippedCli(dir: string): Promise<{ path: string | null }> {
  const candidates = [path.join(dir, CLI_NAME)];
  let cursor = dir;
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(path.join(cursor, "runtime", "scripts", CLI_NAME));
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return { path: candidate };
    } catch {
      /* next */
    }
  }
  return { path: null };
}

async function sha256(file: string): Promise<string | null> {
  try {
    return createHash("sha256")
      .update(await fs.readFile(file))
      .digest("hex");
  } catch {
    return null;
  }
}

/**
 * The privileged half, as its own factory so the two commands can be pinned.
 *
 * `install` writes in place, which leaves a window in which the target is
 * truncated -- and the target is a binary that boot sweeps and the main agent's
 * provisioning tools execute. Staging beside it and renaming closes that
 * window: both paths are in the same directory, so the rename is atomic and a
 * concurrent reader sees either the old CLI or the new one. This is the shape
 * the bare-metal deploy already uses for `runtime-principal`.
 */
export function createSudoInstall(
  exec: (file: string, args: string[], options: { timeout: number }) => Promise<unknown> = async (
    file,
    args,
    options,
  ) => {
    await execFile(file, args, options);
  },
): (bundled: string, target: string) => Promise<void> {
  return async (from: string, to: string) => {
    const staged = `${to}.new`;
    await exec("sudo", ["-n", "install", "-m", "755", "-o", "root", "-g", "root", from, staged], {
      timeout: 15_000,
    });
    await exec("sudo", ["-n", "mv", "-f", staged, to], { timeout: 15_000 });
  };
}

/**
 * Test seam. The three things that make this module untestable as written are
 * all absolute facts about the host: where the CLI goes, that installing it
 * means invoking `sudo`, and where the shipped copy is looked for. All three
 * default to exactly what boot does, so this is an injection point and not a
 * behaviour change -- and it is what lets the no-sudo-when-current guarantee,
 * and each of the four log lines, be a test rather than a comment.
 */
export type SandboxCliDeps = {
  targetPath?: string;
  install?: (bundled: string, target: string) => Promise<void>;
  /** Where the search for the shipped CLI starts. Defaults to this module's
   *  own directory, which in a built runtime is the package's `dist/`. */
  moduleDir?: string;
};

/**
 * Ensure /usr/local/bin/sandbox-agent matches the CLI this build ships.
 * Returns "current" | "installed" | "unavailable" (no shipped copy /
 * non-linux) | "failed" (differs but could not be installed). Every one of
 * them writes a line.
 */
export async function ensureSandboxCliCurrent(log?: Logger, deps: SandboxCliDeps = {}): Promise<string> {
  const target = deps.targetPath ?? CLI_TARGET;

  if (process.platform !== "linux") {
    log?.info(
      `sandbox-cli: unavailable -- host platform is ${process.platform}; ${target} is a Linux-only provisioning path`,
    );
    return "unavailable";
  }

  const dir = deps.moduleDir ?? import.meta.dirname ?? __dirname;
  const shipped = await resolveShippedCli(dir);
  if (!shipped.path) {
    // The packaging defect, said out loud. Provisioning will keep using
    // whatever CLI the host already had, however old that is.
    log?.warn(
      `sandbox-cli: unavailable -- this build ships no ${CLI_NAME} (looked beside ${dir} and in a checkout above it); ${target} is left at whatever the host already had`,
    );
    return "unavailable";
  }

  const [want, have] = await Promise.all([sha256(shipped.path), sha256(target)]);
  if (!want) {
    log?.warn(
      `sandbox-cli: unavailable -- the shipped ${CLI_NAME} at ${shipped.path} could not be read; ${target} left as it is`,
    );
    return "unavailable";
  }

  // The overwhelmingly common case, and always true in a freshly built
  // container: return BEFORE any sudo is attempted.
  if (have === want) {
    log?.info(`sandbox-cli: current -- ${target} matches the shipped ${CLI_NAME} (sha256 ${want.slice(0, 12)})`);
    return "current";
  }

  const install = deps.install ?? createSudoInstall();
  const verb = have ? "updated" : "installed";
  try {
    await install(shipped.path, target);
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

  // An installer that returned is not proof the file landed. Re-read it: the
  // alternative is a journal line claiming an update that never happened,
  // which is the same class of lie the silent no-op was.
  const landed = await sha256(target);
  if (landed !== want) {
    log?.warn(
      `sandbox-cli: ${target} was ${have ? "stale" : "missing"} and the install did not take -- the copy on disk still does not match the shipped ${CLI_NAME}`,
    );
    return "failed";
  }

  log?.info(`sandbox-cli: ${verb} ${target} from ${shipped.path} (sha256 ${want.slice(0, 12)})`);
  return "installed";
}
