import os from "node:os";
import path from "node:path";
import {
  PLAYER_ONE_CONFIG_PATH_ENV,
  PLAYER_ONE_STATE_DIR_ENV,
  type PlayerOneEnvAlias,
  requirePlayerOneEnvAlias,
} from "../canon/env-names.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { isValidProfileName } from "./profile-utils.js";

/** The `--dev` gateway port pair; the canon owns both spellings. */
const PLAYER_ONE_GATEWAY_PORT_ENV = requirePlayerOneEnvAlias("PLAYER_ONE_GATEWAY_PORT");

export type CliProfileParseResult = { ok: true; profile: string | null; argv: string[] } | { ok: false; error: string };

function takeValue(
  raw: string,
  next: string | undefined,
): {
  value: string | null;
  consumedNext: boolean;
} {
  if (raw.includes("=")) {
    const [, value] = raw.split("=", 2);
    const trimmed = (value ?? "").trim();
    return { value: trimmed || null, consumedNext: false };
  }
  const trimmed = (next ?? "").trim();
  return { value: trimmed || null, consumedNext: Boolean(next) };
}

export function parseCliProfileArgs(argv: string[]): CliProfileParseResult {
  if (argv.length < 2) {
    return { ok: true, profile: null, argv };
  }

  const out: string[] = argv.slice(0, 2);
  let profile: string | null = null;
  let sawDev = false;
  let sawCommand = false;

  const args = argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }

    if (sawCommand) {
      out.push(arg);
      continue;
    }

    if (arg === "--dev") {
      if (profile && profile !== "dev") {
        return { ok: false, error: "Cannot combine --dev with --profile" };
      }
      sawDev = true;
      profile = "dev";
      continue;
    }

    if (arg === "--profile" || arg.startsWith("--profile=")) {
      if (sawDev) {
        return { ok: false, error: "Cannot combine --dev with --profile" };
      }
      const next = args[i + 1];
      const { value, consumedNext } = takeValue(arg, next);
      if (consumedNext) {
        i += 1;
      }
      if (!value) {
        return { ok: false, error: "--profile requires a value" };
      }
      if (!isValidProfileName(value)) {
        return {
          ok: false,
          error: 'Invalid --profile (use letters, numbers, "_", "-" only)',
        };
      }
      profile = value;
      continue;
    }

    if (!arg.startsWith("-")) {
      sawCommand = true;
      out.push(arg);
      continue;
    }

    out.push(arg);
  }

  return { ok: true, profile, argv: out };
}

function resolveProfileStateDir(
  profile: string,
  env: Record<string, string | undefined>,
  homedir: () => string,
): string {
  const suffix = profile.toLowerCase() === "default" ? "" : `-${profile}`;
  return path.join(resolveRequiredHomeDir(env as NodeJS.ProcessEnv, homedir), `.player-one${suffix}`);
}

/**
 * The profile's one rule for a DERIVED default, applied to every value it
 * fills so a third copy cannot drift off it (the `--dev` gateway port did:
 * it read and wrote the Player One name alone, so a host-set
 * `PLAYER_ONE_GATEWAY_PORT` was overridden rather than respected, and the
 * bundled `device-pair` and `mattermost` extensions -- which still read the
 * legacy spelling directly -- were left on the default port).
 *
 * An explicit value in EITHER spelling wins and is left exactly as found:
 * copying a host-set legacy value onto the Player One name would mask the
 * `[deprecated-env]` notice the straggler grep exists to find. A value the
 * profile derives is written under BOTH spellings -- the Player One name keeps the
 * canon's own read silent (a legacy-only write fired a false notice, R1/D1
 * 2026-09-02), the legacy name keeps the not-yet-converted direct readers
 * working. Returns the value in force either way.
 */
function fillDerivedDefault(env: Record<string, string | undefined>, name: PlayerOneEnvAlias, derive: () => string): string {
  const explicit = env[name.easy]?.trim() || env[name.legacy]?.trim();
  if (explicit) {
    return explicit;
  }
  const derived = derive();
  env[name.easy] = derived;
  env[name.legacy] = derived;
  return derived;
}

export function applyCliProfileEnv(params: {
  profile: string;
  env?: Record<string, string | undefined>;
  homedir?: () => string;
}) {
  const env = params.env ?? (process.env as Record<string, string | undefined>);
  const homedir = params.homedir ?? os.homedir;
  const profile = params.profile.trim();
  if (!profile) {
    return;
  }

  // Convenience only: fill defaults, never override explicit env values.
  env.PLAYER_ONE_PROFILE = profile;

  const stateDir = fillDerivedDefault(env, PLAYER_ONE_STATE_DIR_ENV, () => resolveProfileStateDir(profile, env, homedir));

  fillDerivedDefault(env, PLAYER_ONE_CONFIG_PATH_ENV, () => path.join(stateDir, "1p.json"));

  if (profile === "dev") {
    fillDerivedDefault(env, PLAYER_ONE_GATEWAY_PORT_ENV, () => "19001");
  }
}
