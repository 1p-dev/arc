import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  isFixtureProviderEnvVarName,
  isOutboundTrustEnvVarName,
  isStateDirDotEnvRefusedOutboundTrustVarName,
} from "./host-env-security.js";

const log = createSubsystemLogger("env");

/** Exported so a log sweep or a test matches the refusal exactly. */
export const STATE_DIR_DOTENV_VAR_REFUSED_EVENT = "state-dir-dotenv-var-refused";
/** Exported so a log sweep or a test matches the legacy outbound-trust warning. */
export const STATE_DIR_DOTENV_VAR_WARN_EVENT = "state-dir-dotenv-var-warn";

const reportedRefusals = new Set<string>();
const reportedWarnings = new Set<string>();

/** Once per name and process, never with its value. */
function reportRefusedDotEnvVar(key: string): void {
  if (reportedRefusals.has(key)) {
    return;
  }
  reportedRefusals.add(key);
  log.warn(`state dir .env var ${key} not applied: only the host's own environment may set it`, {
    evt: STATE_DIR_DOTENV_VAR_REFUSED_EVENT,
    name: key,
  });
}

/** Once per name and process, never with its value. */
function reportLegacyOutboundTrustDotEnvVar(key: string): void {
  if (reportedWarnings.has(key)) {
    return;
  }
  reportedWarnings.add(key);
  log.warn(`state dir .env var ${key} is an outbound trust setting; move it to the host or service environment`, {
    evt: STATE_DIR_DOTENV_VAR_WARN_EVENT,
    name: key,
  });
}

/** The state dir's `.env` as process.env named it at boot; unset until `loadDotEnvAtBoot` runs. */
let bootStateDirEnvFile: string | undefined;
/** The names the process environment held before the boot load; unset until `loadDotEnvAtBoot` runs. */
let namesBeforeBootLoad: ReadonlySet<string> | undefined;

/**
 * Loads the state dir's `.env` (`$PLAYER_ONE_STATE_DIR/.env`, else
 * `~/.1p/.env`) into `process.env` without overriding a name that is already
 * set. Every config read of the real process env calls it (`config/io.ts`), so
 * a value the file holds comes back after something deleted it.
 *
 * The file is the one `loadDotEnvAtBoot` fixed when the process started, not
 * wherever process.env points now. Config env and a skill's env can no longer
 * set PLAYER_ONE_STATE_DIR (infra/runtime-location-env.ts), but before they
 * refused it, either could point it at an agent's workspace, and the next
 * config read loaded that workspace's `.env`, proxy and TLS switches included
 * (#14 security review). A process that never boots through the CLI (a test, a
 * library caller) resolves the state dir each time.
 *
 * A `.env` in the working directory is never read. That file belongs to
 * whatever directory the process started in: `/app` in the container, which
 * the gateway's own user owns, the service user's home on a host, a project
 * folder an agent works in. An agent can write all of those, and every config
 * read used to copy the file into the gateway's `process.env` unfiltered. The
 * state dir's file is a protected path (`infra/agent-protected-path.ts`), so
 * only the host writes it.
 *
 * The development and test fixture switches (`isFixtureProviderEnvVarName`:
 * `PLAYER_ONE_DEV_FAKE_*`, `PLAYER_ONE_TEST_*`, `PLAYER_ONE_A2A_TEST_*`) are
 * never taken from the file: they are the host's alone, set in the process or
 * service unit environment, as config env and a skill's env already refuse
 * them. The file is protected, but it is the one place below the host an agent
 * could reach, and this load runs again on every config read. Checked here,
 * where the file is read, so the gates that read those names (`dev-fake/gate.ts`
 * stays a leaf) need no idea where a value came from.
 */
// `quiet` is kept for callers; the load itself never prints.
export function loadDotEnv(_opts?: { quiet?: boolean }): void {
  const stateDirEnvFile = bootStateDirEnvFile ?? path.join(resolvePlayerOneStateDir(process.env), ".env");
  if (!fs.existsSync(stateDirEnvFile)) {
    return;
  }
  let parsed: Record<string, string>;
  try {
    parsed = dotenv.parse(fs.readFileSync(stateDirEnvFile));
  } catch {
    return;
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (isFixtureProviderEnvVarName(key) || isStateDirDotEnvRefusedOutboundTrustVarName(key)) {
      reportRefusedDotEnvVar(key);
      continue;
    }
    if (isOutboundTrustEnvVarName(key)) {
      reportLegacyOutboundTrustDotEnvVar(key);
    }
    // Never override a name already set (dotenv's `override: false`).
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/**
 * Fixes the state dir from process.env as it is now, then loads its `.env`.
 * The CLI calls it once, at start (`cli/run-main.ts`, the gateway included),
 * after the profile and before anything reads the config.
 */
export function loadDotEnvAtBoot(opts?: { quiet?: boolean }): void {
  bootStateDirEnvFile = path.join(resolvePlayerOneStateDir(process.env), ".env");
  namesBeforeBootLoad = new Set(Object.keys(process.env));
  loadDotEnv(opts);
}

/**
 * Whether a name in process.env was put there by the state dir's `.env` rather than by whatever started the process
 * (a container's environment, a service unit, the shell). The file never overrides a name already set, so a name
 * the process did not hold before the boot load came from it. False before the boot load, and in a process that
 * never boots through the CLI. A setting that only the host may choose (`PLAYER_ONE_UI_ASSET_ORIGIN`) ignores a
 * value from the file: the file is protected, but it is the one place below the host an agent could reach.
 */
export function isSetByStateDirDotEnv(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return namesBeforeBootLoad !== undefined && env[name] !== undefined && !namesBeforeBootLoad.has(name);
}

/** Test-only: forget the state dir fixed at boot. */
export const __testing = {
  forgetBootStateDir(): void {
    bootStateDirEnvFile = undefined;
    namesBeforeBootLoad = undefined;
  },
  resetReportedRefusals(): void {
    reportedRefusals.clear();
    reportedWarnings.clear();
  },
};
