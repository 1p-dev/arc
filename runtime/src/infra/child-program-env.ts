import { normalizeEnvVarKey } from "./host-env-security.js";

/**
 * Names that steer the programs the gateway itself runs: git (workspace init,
 * marketplace clones), python3 (the forge skill scanner), the package
 * managers skills-install drives (brew, npm, pnpm, yarn, bun, go, uv, apt),
 * gcloud, and the editors, pagers and askpass helpers any of them may start.
 * The gateway's children inherit its process.env, so a value a config write
 * or a skill's env puts there decides which code those programs load, which
 * index they install from, or which helper they run, as the gateway's user.
 * Config env (config/config-env-vars.ts) and a skill's env
 * (agents/skills/env-overrides.ts) both refuse them; the host sets them in its
 * own environment, and a command an agent runs may still be handed them
 * through the exec policy (#14 security review, round 2).
 *
 * Whole families are refused, less the few names in each that only shape
 * output or identity, so a variable a tool adds later is covered too. The exec
 * policy's own override names (host-env-security-policy.json: GIT_SSH_COMMAND,
 * GIT_CONFIG_*, NPM_CONFIG_*, EDITOR, PAGER and the rest) are refused through
 * isDangerousHostEnvOverrideVarName beside this.
 */
const STEERING_PREFIXES = ["PYTHON", "UV_", "PIP_", "HOMEBREW_", "YARN_", "COREPACK_", "GIT_"] as const;

/** Names inside a refused family that change nothing a program loads or runs. */
const HARMLESS_IN_FAMILY: ReadonlySet<string> = new Set([
  "PYTHONUNBUFFERED",
  "PYTHONIOENCODING",
  "PYTHONDONTWRITEBYTECODE",
  "PYTHONUTF8",
  "PYTHONNOUSERSITE",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_DATE",
]);

const STEERING_NAMES: ReadonlySet<string> = new Set([
  "EDITOR",
  "VISUAL",
  "PAGER",
  "BROWSER",
  "SSH_ASKPASS",
  "SUDO_ASKPASS",
  "APT_CONFIG",
  "CLOUDSDK_CONFIG",
  "GOPROXY",
  "GOSUMDB",
  "GONOSUMDB",
  "GONOSUMCHECK",
  "GONOPROXY",
  "GOPRIVATE",
  "GOINSECURE",
  "GOTOOLCHAIN",
  "GOENV",
  "GOPATH",
  "GOBIN",
  "GOROOT",
]);

/** True for a name that steers a program the gateway runs, in any case. */
export function isChildProgramSteeringEnvVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  if (key === null) {
    return false;
  }
  const upper = key.toUpperCase();
  if (STEERING_NAMES.has(upper)) {
    return true;
  }
  return !HARMLESS_IN_FAMILY.has(upper) && STEERING_PREFIXES.some((prefix) => upper.startsWith(prefix));
}
