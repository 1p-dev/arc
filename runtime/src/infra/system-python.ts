import fsSync from "node:fs";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * Isolated mode. `-I` makes Python ignore every `PYTHON*` environment variable
 * (`PYTHONPATH`, `PYTHONHOME`, `PYTHONSTARTUP`) and the per-user site, and it
 * keeps the current directory off `sys.path`. The gateway's own Python helpers
 * run with it so a `sitecustomize.py` an agent principal drops on the image's
 * `PYTHONPATH` (`${PLAYER_ONE_TOOLS}/pip`, a group-writable tools tree) cannot
 * run inside the gateway's interpreter as the gateway user (#14 review).
 */
export const PYTHON_ISOLATED_FLAG = "-I";

/**
 * Fixed system interpreters, tried in order; each is owned by the system, none
 * is under the agent-writable tools tree: Debian and Ubuntu (the image, the
 * bare-metal hosts), Homebrew on Apple silicon and Intel, and NixOS's system
 * profile.
 */
const SYSTEM_PYTHON3_CANDIDATES = [
  "/usr/bin/python3",
  "/opt/homebrew/bin/python3",
  "/usr/local/bin/python3",
  "/run/current-system/sw/bin/python3",
] as const;

const log = createSubsystemLogger("infra/system-python");

/** Exported so a log sweep or a test matches the refusal exactly. */
export const SYSTEM_PYTHON_UNAVAILABLE_EVENT = "system-python-unavailable";

const reportedUnavailable = new Set<string>();

function canExecute(binPath: string): boolean {
  try {
    fsSync.accessSync(binPath, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * An absolute system `python3` for a helper the gateway runs for itself, or
 * undefined when none is executable. Any host-only `extraCandidates` (the
 * pinned-write override) come first, then the fixed system paths. There is no
 * fallback to `python3` by name: `PATH` begins with the group-writable tools
 * tree, so a helper with no system interpreter is refused rather than run off
 * whatever `python3` comes first there (#14 review, round 4).
 */
export function resolveSystemPython3(extraCandidates: readonly (string | undefined)[] = []): string | undefined {
  for (const candidate of [...extraCandidates, ...SYSTEM_PYTHON3_CANDIDATES]) {
    if (candidate && canExecute(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Says once per helper and process, at warn, that it was refused for want of
 * a system interpreter, and how the host fixes it. Returns the same text for
 * the caller's error.
 */
export function reportSystemPythonUnavailable(helper: string, hostFix: string): string {
  const message = `${helper} refused: no system python3 at ${SYSTEM_PYTHON3_CANDIDATES.join(", ")}; ${hostFix}`;
  if (!reportedUnavailable.has(helper)) {
    reportedUnavailable.add(helper);
    log.warn(message, { evt: SYSTEM_PYTHON_UNAVAILABLE_EVENT, helper });
  }
  return message;
}

/** Test-only: forget which refusals were already reported. */
export const __testing = {
  resetReported(): void {
    reportedUnavailable.clear();
  },
  candidates: SYSTEM_PYTHON3_CANDIDATES,
};
