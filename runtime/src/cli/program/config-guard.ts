import { readConfigFileSnapshot } from "../../config/config.js";
import type { RuntimeEnv } from "../../runtime.js";
import { shouldMigrateStateFromPath } from "../argv.js";

// `gateway` is allowed in full, subcommand and all. The gateway runtime repairs
// a salvageable config itself -- `readGatewayBootConfigSnapshot()` sanitizes it
// in memory and `reconcileContainerConfigBeforePluginDiscovery()` drops retired
// plugin roots on disk before discovery -- and every other runtime subcommand
// either talks to an already-running runtime over RPC or controls the service.
// Exiting here takes that repair with it, and the container has no other way to
// self-heal: tenant-1a2b3c4e crash-looped on 0.3.177 because it did.
//
// It must NOT key on the subcommand. Issue #221 let the bare `runtime` through
// and the container still died, because the shipped argv is
// `runtime --bind lan --port 18789` (ops/deploy/start.sh) and
// `getCommandPathWithRootOptions` knows only the ROOT options -- it reads `lan`
// as the subcommand. Every other command stays fail-closed, and strict config
// reads and writes are unchanged.
const ALLOWED_INVALID_COMMANDS = new Set(["doctor", "logs", "health", "help", "status", "gateway"]);
let didRunDoctorConfigFlow = false;
let configSnapshotPromise: Promise<Awaited<ReturnType<typeof readConfigFileSnapshot>>> | null = null;

function resetConfigGuardStateForTests() {
  didRunDoctorConfigFlow = false;
  configSnapshotPromise = null;
}

async function getConfigSnapshot() {
  // Tests often mutate config fixtures; caching can make those flaky.
  if (process.env.VITEST === "true") {
    return readConfigFileSnapshot();
  }
  configSnapshotPromise ??= readConfigFileSnapshot();
  return configSnapshotPromise;
}

export async function ensureConfigReady(params: {
  runtime: RuntimeEnv;
  commandPath?: string[];
  suppressDoctorStdout?: boolean;
  /** Print the preflight's panels on stderr: the command's stdout is a protocol (`acp`, #780). */
  doctorStdoutToStderr?: boolean;
}): Promise<void> {
  const commandPath = params.commandPath ?? [];
  let preflightSnapshot: Awaited<ReturnType<typeof readConfigFileSnapshot>> | null = null;
  if (!didRunDoctorConfigFlow && shouldMigrateStateFromPath(commandPath)) {
    didRunDoctorConfigFlow = true;
    const runDoctorConfigPreflight = async () =>
      (await import("../../commands/doctor-config-preflight.js")).runDoctorConfigPreflight({
        // Keep ordinary CLI startup on the lightweight validation path.
        migrateState: false,
        invalidConfigNote: false,
      });
    if (params.doctorStdoutToStderr && !params.suppressDoctorStdout) {
      // The panels are clack notes, which write to process.stdout; while the
      // preflight runs, that is stderr.
      const originalStdoutWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = process.stderr.write.bind(process.stderr);
      try {
        preflightSnapshot = (await runDoctorConfigPreflight()).snapshot;
      } finally {
        process.stdout.write = originalStdoutWrite;
      }
    } else if (!params.suppressDoctorStdout) {
      preflightSnapshot = (await runDoctorConfigPreflight()).snapshot;
    } else {
      const originalStdoutWrite = process.stdout.write.bind(process.stdout);
      const originalSuppressNotes = process.env.PLAYER_ONE_SUPPRESS_NOTES;
      process.stdout.write = (() => true) as unknown as typeof process.stdout.write;
      process.env.PLAYER_ONE_SUPPRESS_NOTES = "1";
      try {
        preflightSnapshot = (await runDoctorConfigPreflight()).snapshot;
      } finally {
        process.stdout.write = originalStdoutWrite;
        if (originalSuppressNotes === undefined) {
          delete process.env.PLAYER_ONE_SUPPRESS_NOTES;
        } else {
          process.env.PLAYER_ONE_SUPPRESS_NOTES = originalSuppressNotes;
        }
      }
    }
  }

  const snapshot = preflightSnapshot ?? (await getConfigSnapshot());
  const commandName = commandPath[0];
  const allowInvalid = commandName ? ALLOWED_INVALID_COMMANDS.has(commandName) : false;
  const { formatConfigIssueLines } = await import("../../config/issue-format.js");
  const issues =
    snapshot.exists && !snapshot.valid ? formatConfigIssueLines(snapshot.issues, "-", { normalizeRoot: true }) : [];
  const legacyIssues = snapshot.legacyIssues.length > 0 ? formatConfigIssueLines(snapshot.legacyIssues, "-") : [];

  const invalid = snapshot.exists && !snapshot.valid;
  if (!invalid) {
    return;
  }

  // The gateway repairs some of what this guard would call invalid, in the same
  // process, a moment from now. When that repair is the WHOLE of the problem
  // (only legacy keys the boot migrates automatically, or only load paths that
  // no longer exist and the gateway's own bootstrap removes), say so in a line
  // rather than printing a red banner over a boot that is about to be clean.
  // Anything else, any other command, prints exactly what it always did.
  // Nothing is written here.
  if (commandName === "gateway") {
    if (snapshot.legacyIssues.length > 0) {
      const { pendingLegacyConfigMigration } = await import("../../config/legacy-migrate.js");
      const pendingLegacy = pendingLegacyConfigMigration({
        parsed: snapshot.parsed,
        resolved: snapshot.resolved,
        legacyIssues: snapshot.legacyIssues,
      });
      if (pendingLegacy) {
        params.runtime.error(
          "Config: legacy config keys detected; the gateway migrates them automatically as it starts:\n" +
            legacyIssues.map((issue) => `  ${issue}`).join("\n"),
        );
        return;
      }
    }
    const { pendingContainerLoadPathRepair } = await import("../../config/container-bootstrap.js");
    const pending = pendingContainerLoadPathRepair({ parsed: snapshot.parsed, issues: snapshot.issues });
    if (pending && legacyIssues.length === 0) {
      params.runtime.error(
        "Config: plugin paths left by an earlier image layout are no longer in the image; " +
          "the gateway removes them from the config as it starts:\n" +
          pending.map((entry) => `  - ${entry}`).join("\n"),
      );
      return;
    }
  }

  const [{ colorize, isRich, theme }, { shortenHomePath }] = await Promise.all([
    import("../../terminal/theme.js"),
    import("../../utils.js"),
    import("../command-format.js"),
  ]);
  const rich = isRich();
  const muted = (value: string) => colorize(rich, theme.muted, value);
  const error = (value: string) => colorize(rich, theme.error, value);
  const heading = (value: string) => colorize(rich, theme.heading, value);

  params.runtime.error(heading("Config invalid"));
  params.runtime.error(`${muted("File:")} ${muted(shortenHomePath(snapshot.path))}`);
  if (issues.length > 0) {
    params.runtime.error(muted("Problem:"));
    params.runtime.error(issues.map((issue) => `  ${error(issue)}`).join("\n"));
  }
  if (legacyIssues.length > 0) {
    params.runtime.error(muted("Legacy config keys detected:"));
    params.runtime.error(legacyIssues.map((issue) => `  ${error(issue)}`).join("\n"));
  }
  params.runtime.error("");
  params.runtime.error(
    muted(
      "If these are keys an upgrade stopped recognising, list them with:\n" +
        "  node --import tsx scripts/strip-unknown-config-keys.ts\n" +
        "and re-run it with --write to remove them. Otherwise fix the file by hand.",
    ),
  );
  if (!allowInvalid) {
    params.runtime.exit(1);
  }
}

export const __test__ = {
  resetConfigGuardStateForTests,
};
