import fsSync from "node:fs";

/**
 * Isolated mode. `-I` makes Python ignore every `PYTHON*` environment variable
 * (`PYTHONPATH`, `PYTHONHOME`, `PYTHONSTARTUP`) and the per-user site, and it
 * keeps the current directory off `sys.path`. The gateway's own Python helpers
 * run with it so a `sitecustomize.py` an agent principal drops on the image's
 * `PYTHONPATH` (`${PLAYER_ONE_TOOLS}/pip`, a group-writable tools tree) cannot
 * run inside the gateway's interpreter as the gateway user (#14 review).
 */
export const PYTHON_ISOLATED_FLAG = "-I";

/** Fixed system interpreters, tried in order; none is under the agent-writable tools tree. */
const SYSTEM_PYTHON3_CANDIDATES = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"] as const;

function canExecute(binPath: string): boolean {
  try {
    fsSync.accessSync(binPath, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * An absolute system `python3` for a helper the gateway runs for itself. The
 * fixed system paths come first (and any host-only `extraCandidates`, such as
 * the pinned-write override, ahead of them), so the interpreter is never taken
 * from `PATH`, whose first entries are the group-writable tools tree. Falls
 * back to the bare name only when no absolute candidate is executable (not the
 * container, where `/usr/bin/python3` is present).
 */
export function resolveSystemPython3(extraCandidates: readonly (string | undefined)[] = []): string {
  for (const candidate of [...extraCandidates, ...SYSTEM_PYTHON3_CANDIDATES]) {
    if (candidate && canExecute(candidate)) {
      return candidate;
    }
  }
  return "python3";
}
