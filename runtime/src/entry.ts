#!/usr/bin/env node
// 1.2 env flip (2026-09-02): evaluate the canon env-alias mapping FIRST, so a
// legacy-only environment (bare metal, an older daemon unit) reaches the
// flipped PLAYER_ONE_* read sites before any import below can read one (cli/profile
// and the respawn plan read pair names at startup). Module evaluation order
// follows import order; this line stays the first import.
import "./canon/env-names.js";
import { spawn } from "node:child_process";
import { enableCompileCache } from "node:module";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { CLI_WRAPPER_ENTRY_PAIRS } from "./canon/cli-launcher.js";
import { formatProductVersionLine } from "./canon/product-name.js";
import { isRootHelpInvocation, isRootVersionInvocation } from "./cli/argv.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./cli/profile.js";
import { normalizeWindowsArgv } from "./cli/windows-argv.js";
import { buildCliRespawnPlan } from "./entry.respawn.js";
import { installBootModuleTrace } from "./infra/boot-module-trace.js";
import { recordCoreBootMark } from "./infra/core-boot-marks.js";
import { ensurePlayerOneExecMarkerOnProcess } from "./infra/player-one-exec-env.js";
import { isTruthyEnvValue, normalizeEnv } from "./infra/env.js";
import { isMainModule } from "./infra/is-main.js";
import { installProcessWarningFilter } from "./infra/warning-filter.js";
import { attachChildProcessBridge } from "./process/child-process-bridge.js";

// The boot marks' switch, read once: `PLAYER_ONE_BOOT_MARKS=1` (also true, yes, on)
// prints the `[core-boot]` marks; unset, a boot prints none of them. Its own
// variable, not PLAYER_ONE_BOOT_TRACE (the per-module load firehose). Inline here
// rather than imported from the tracer so the entry stays a small chunk.
const BOOT_MARKS = /^(1|true|yes|on)$/i.test((process.env.PLAYER_ONE_BOOT_MARKS ?? "").trim());

function shouldForceReadOnlyAuthStore(argv: string[]): boolean {
  const tokens = argv.slice(2).filter((token) => token.length > 0 && !token.startsWith("-"));
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index] === "secrets" && tokens[index + 1] === "audit") {
      return true;
    }
  }
  return false;
}

// Guard: only run entry-point logic when this file is the main module.
// The bundler may import entry.js as a shared dependency when dist/index.js
// is the actual entry point; without this guard the top-level code below
// would call runCli a second time, starting a duplicate runtime that fails
// on the lock / port and crashes the process.
if (
  !isMainModule({
    currentFile: fileURLToPath(import.meta.url),
    wrapperEntryPairs: [...CLI_WRAPPER_ENTRY_PAIRS],
  })
) {
  // Imported as a dependency — skip all entry-point side effects.
} else {
  const { installGaxiosFetchCompat } = await import("./infra/gaxios-fetch-compat.js");

  await installGaxiosFetchCompat();
  process.title = "openclaw";
  ensurePlayerOneExecMarkerOnProcess();
  installProcessWarningFilter();
  normalizeEnv();
  // Loader-level boot module trace (PLAYER_ONE_BOOT_TRACE; off by default). Installed
  // here -- before the gateway runtime and team-orchestration plugin are
  // dynamically imported -- so it captures the whole boot graph from our loader.
  installBootModuleTrace();
  // Pre-main is otherwise one silent number: `cli-entry` is the first mark and
  // it sits after the whole CLI bundle has loaded. This line and the two around
  // the bundle import below split it into node start, bundle load and the
  // rest, in the same `[core-boot]` shape. Inline on purpose: importing the
  // tracer here would pull its chunk into the entry. Behind the same switch as
  // the tracer (`PLAYER_ONE_BOOT_MARKS=1`, read once at the top): off, none print.
  // Recorded on every boot for the boot timing summary; printed only with the switch.
  recordCoreBootMark("entry");
  if (BOOT_MARKS) {
    console.log(`[core-boot] +${Math.round(process.uptime() * 1000)}ms entry`);
  }
  if (!isTruthyEnvValue(process.env.NODE_DISABLE_COMPILE_CACHE)) {
    try {
      enableCompileCache();
    } catch {
      // Best-effort only; never block startup.
    }
  }

  if (shouldForceReadOnlyAuthStore(process.argv)) {
    process.env.PLAYER_ONE_AUTH_STORE_READONLY = "1";
  }

  if (process.argv.includes("--no-color")) {
    process.env.NO_COLOR = "1";
    process.env.FORCE_COLOR = "0";
  }

  function ensureCliRespawnReady(): boolean {
    const plan = buildCliRespawnPlan();
    if (!plan) {
      return false;
    }

    const child = spawn(process.execPath, plan.argv, {
      stdio: "inherit",
      env: plan.env,
    });

    attachChildProcessBridge(child);

    child.once("exit", (code, signal) => {
      if (signal) {
        process.exitCode = 1;
        return;
      }
      process.exit(code ?? 1);
    });

    child.once("error", (error) => {
      console.error(
        "[openclaw] Failed to respawn CLI:",
        error instanceof Error ? (error.stack ?? error.message) : error,
      );
      process.exit(1);
    });

    // Parent must not continue running the CLI.
    return true;
  }

  function tryHandleRootVersionFastPath(argv: string[]): boolean {
    if (!isRootVersionInvocation(argv)) {
      return false;
    }
    Promise.all([import("./version.js"), import("./infra/git-commit.js")])
      .then(([{ VERSION }, { resolveCommitHash }]) => {
        const commit = resolveCommitHash({ moduleUrl: import.meta.url });
        console.log(formatProductVersionLine(VERSION, commit));
        process.exit(0);
      })
      .catch((error) => {
        console.error(
          "[openclaw] Failed to resolve version:",
          error instanceof Error ? (error.stack ?? error.message) : error,
        );
        process.exitCode = 1;
      });
    return true;
  }

  process.argv = normalizeWindowsArgv(process.argv);

  if (!ensureCliRespawnReady()) {
    const parsed = parseCliProfileArgs(process.argv);
    if (!parsed.ok) {
      // Keep it simple; Commander will handle rich help/errors after we strip flags.
      console.error(`[openclaw] ${parsed.error}`);
      process.exit(2);
    }

    if (parsed.profile) {
      applyCliProfileEnv({ profile: parsed.profile });
      // Keep Commander and ad-hoc argv checks consistent.
      process.argv = parsed.argv;
    }

    if (!tryHandleRootVersionFastPath(process.argv)) {
      runMainOrRootHelp(process.argv);
    }
  }
}

export function tryHandleRootHelpFastPath(
  argv: string[],
  deps: {
    outputRootHelp?: () => void;
    onError?: (error: unknown) => void;
  } = {},
): boolean {
  if (!isRootHelpInvocation(argv)) {
    return false;
  }
  const handleError =
    deps.onError ??
    ((error: unknown) => {
      console.error(
        "[openclaw] Failed to display help:",
        error instanceof Error ? (error.stack ?? error.message) : error,
      );
      process.exitCode = 1;
    });
  if (deps.outputRootHelp) {
    try {
      deps.outputRootHelp();
    } catch (error) {
      handleError(error);
    }
    return true;
  }
  import("./cli/program/root-help.js")
    .then(({ outputRootHelp }) => {
      outputRootHelp();
    })
    .catch(handleError);
  return true;
}

function runMainOrRootHelp(argv: string[]): void {
  if (tryHandleRootHelpFastPath(argv)) {
    return;
  }
  recordCoreBootMark("cli-import");
  if (BOOT_MARKS) {
    console.log(`[core-boot] +${Math.round(process.uptime() * 1000)}ms cli-import`);
  }
  import("./cli/run-main.js")
    .then(({ runCli }) => {
      recordCoreBootMark("cli-loaded");
      if (BOOT_MARKS) {
        console.log(`[core-boot] +${Math.round(process.uptime() * 1000)}ms cli-loaded`);
      }
      return runCli(argv);
    })
    .catch((error) => {
      console.error("[openclaw] Failed to start CLI:", error instanceof Error ? (error.stack ?? error.message) : error);
      process.exitCode = 1;
    });
}
