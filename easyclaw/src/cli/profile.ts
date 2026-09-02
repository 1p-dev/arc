import os from "node:os";
import path from "node:path";
import { EASY_CONFIG_PATH_ENV, EASY_STATE_DIR_ENV } from "../canon/env-names.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { isValidProfileName } from "./profile-utils.js";

export type CliProfileParseResult =
  | { ok: true; profile: string | null; argv: string[] }
  | { ok: false; error: string };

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
  return path.join(resolveRequiredHomeDir(env as NodeJS.ProcessEnv, homedir), `.openclaw${suffix}`);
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
  env.OPENCLAW_PROFILE = profile;

  // An explicit value in EITHER spelling is respected (the canon prefers the
  // Easy name, so a legacy-spelled default here would silently lose to a
  // host-set EASY_STATE_DIR and split state). Values the profile DERIVES are
  // written under BOTH spellings: the Easy name keeps the canon's own read
  // silent (a legacy-only pin fired a false [deprecated-env] notice, R1/D1
  // 2026-09-02), the legacy name keeps not-yet-converted direct readers (the
  // daemon service env snapshot among them) working. A host-set legacy value
  // is left exactly as found -- copying it to the Easy name would mask the
  // genuine deprecation notice the straggler grep exists to find.
  const explicitStateDir =
    env[EASY_STATE_DIR_ENV.easy]?.trim() || env[EASY_STATE_DIR_ENV.legacy]?.trim();
  const stateDir = explicitStateDir || resolveProfileStateDir(profile, env, homedir);
  if (!explicitStateDir) {
    env[EASY_STATE_DIR_ENV.easy] = stateDir;
    env[EASY_STATE_DIR_ENV.legacy] = stateDir;
  }

  const explicitConfigPath =
    env[EASY_CONFIG_PATH_ENV.easy]?.trim() || env[EASY_CONFIG_PATH_ENV.legacy]?.trim();
  if (!explicitConfigPath) {
    const configPath = path.join(stateDir, "openclaw.json");
    env[EASY_CONFIG_PATH_ENV.easy] = configPath;
    env[EASY_CONFIG_PATH_ENV.legacy] = configPath;
  }

  if (profile === "dev" && !env.OPENCLAW_GATEWAY_PORT?.trim()) {
    env.OPENCLAW_GATEWAY_PORT = "19001";
  }
}
