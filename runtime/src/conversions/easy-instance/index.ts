/**
 * One-time conversion of a restored OLD Easy instance export into a tree
 * Player One boots from (operator decisions, 2026-10-16). Temporary: this
 * directory is removed before open-sourcing; `../README.md` says how.
 *
 * WHERE IT RUNS. The container pre-flight (`ops/deploy/docker-setup.mjs`)
 * calls `runEasyInstanceConversionAtBoot` first, before it seeds or reads a
 * config and before the gateway exists, as `node` after `start.sh`'s root
 * ownership sweep. It reaches this module through the package's
 * `./conversions/easy-instance` export. Bare metal never runs the pre-flight.
 *
 * THE GATE (`detect.ts`). Nothing happens on a fresh volume, on bare metal or
 * on an instance whose marker says complete, except that a converted instance
 * gets its `~/.openclaw` link back at every boot.
 *
 * THE ORDER. Each step is idempotent, and the marker
 * (`<state>/.converted-from-easy.json`) is written "in-progress" before the
 * first change, so a run that dies part way resumes on the next boot:
 *
 *   1. checkpoint every runtime database's WAL;
 *   2. `easy.db` -> `1p.db` (the runtime's own adoptLegacyDbFile), quick_check;
 *   3. the empty stray databases and the home tree's link to the orchestration store;
 *   4. the Fold path columns in the orchestration store (the only content rewrite);
 *   5. each workspace's `.openclaw/` -> `.1p/`;
 *   6. the custom-skills caches;
 *   7. the old backups and junk (an allowlist, `junk.ts`);
 *   8. the old-name config links;
 *   9. world-readable credential files -> 0600;
 *  10. `~/.openclaw` -> `.1p`;
 *  11. `openclaw.json` -> `1p.json`, last, because its old name is the
 *      strongest sign of an unconverted tree should the marker ever be lost;
 *  12. the marker, "complete", with the report.
 *
 * A step that cannot finish safely throws `EasyConversionRefusal`, which fails
 * the pre-flight and so the container: a crash loop with a clear line is
 * better than a gateway that boots an empty instance on a half-converted tree.
 *
 * DRY RUN. `PLAYER_ONE_EASY_CONVERSION_DRY_RUN=1` prints the plan and changes
 * nothing. At boot it then stops the pre-flight, for the same reason: booting
 * the gateway on the unconverted tree would write a fresh config and database
 * that hide the old ones from the next, real, run.
 */

import { writeJsonFileAtomic } from "../../migrations/filesystem-migrations.js";
import { VERSION } from "../../version.js";
import {
  type ConversionContext,
  type ConversionLogger,
  type ConversionReport,
  EASY_CONVERSION_DRY_RUN_ENV,
  EASY_CONVERSION_VERSION,
  EasyConversionRefusal,
  emptyReport,
  formatBytes,
  resolveConversionRoots,
} from "./context.js";
import { type ConversionMarker, detectEasyInstance, markerPath } from "./detect.js";
import { removeJunk } from "./junk.js";
import {
  adoptMainDatabase,
  assertConvertible,
  checkpointDatabases,
  ensureOldConfigHomeLink,
  removeSkillCaches,
  removeStaleConfigLinks,
  removeStrayDatabases,
  renameConfig,
  renameWorkspaceStateDirs,
  rewriteFoldPaths,
  tightenCredentialModes,
} from "./steps.js";

export { EASY_CONVERSION_DRY_RUN_ENV, EASY_CONVERSION_MARKER_FILENAME, EasyConversionRefusal } from "./context.js";
export type { ConversionLogger, ConversionReport } from "./context.js";

export type EasyConversionOutcome =
  | { state: "bare-metal" | "none" }
  | { state: "converted"; oldConfigHomeLink: string }
  | { state: "planned" | "completed"; signals: string[]; resumed: boolean; report: ConversionReport };

const PREFIX = "[easy-conversion]";

const consoleLogger: ConversionLogger = {
  info: (message) => console.log(`${PREFIX} ${message}`),
  warn: (message) => console.warn(`${PREFIX} WARNING: ${message}`),
};

const STEPS: ReadonlyArray<(ctx: ConversionContext) => void> = [
  checkpointDatabases,
  adoptMainDatabase,
  removeStrayDatabases,
  rewriteFoldPaths,
  renameWorkspaceStateDirs,
  removeSkillCaches,
  removeJunk,
  removeStaleConfigLinks,
  tightenCredentialModes,
  (ctx) => {
    ctx.report.oldConfigHomeLink = ensureOldConfigHomeLink(ctx.roots, ctx.log, ctx.dryRun);
  },
  renameConfig,
];

export function runEasyInstanceConversion(
  options: { env?: NodeJS.ProcessEnv; dryRun?: boolean; log?: ConversionLogger; now?: () => Date } = {},
): EasyConversionOutcome {
  const env = options.env ?? process.env;
  const log = options.log ?? consoleLogger;
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? (() => new Date());
  const roots = resolveConversionRoots(env);
  const detection = detectEasyInstance(roots, env);

  if (detection.state === "bare-metal") {
    return { state: "bare-metal" };
  }
  if (detection.state === "none") {
    for (const note of detection.notes) {
      log.warn(note);
    }
    return { state: "none" };
  }
  if (detection.state === "converted") {
    if (!detection.marker) {
      log.warn(`${markerPath(roots)} is unreadable; treated as converted, so nothing is removed or renamed`);
    }
    return { state: "converted", oldConfigHomeLink: ensureOldConfigHomeLink(roots, log, dryRun) };
  }

  const resumed = detection.state === "resume";
  const signals = resumed ? (detection.marker.signals ?? []) : detection.signals;
  const startedAt = resumed ? detection.marker.startedAt : now().toISOString();
  log.info(
    `${dryRun ? "dry run, nothing is changed: " : ""}${resumed ? "resuming the conversion" : "old Easy instance found"} ` +
      `(${signals.join(", ") || "marker"}); state ${roots.stateDir}, home ${roots.configHome}`,
  );
  const ctx: ConversionContext = { roots, env, dryRun, log, report: emptyReport() };
  const marker = (status: ConversionMarker["status"], extra: Partial<ConversionMarker> = {}): void => {
    writeJsonFileAtomic(markerPath(roots), {
      version: EASY_CONVERSION_VERSION,
      conversion: "easy-instance",
      status,
      startedAt,
      build: VERSION,
      signals,
      ...extra,
    } satisfies ConversionMarker);
  };
  assertConvertible(ctx);
  if (!dryRun) {
    marker("in-progress");
  }
  for (const step of STEPS) {
    step(ctx);
  }
  if (!dryRun) {
    marker("complete", { completedAt: now().toISOString(), report: ctx.report });
  }
  const { report } = ctx;
  log.info(
    `${dryRun ? "plan" : "done"}: config ${report.config.renamedFrom ?? "unchanged"}, ` +
      `database ${report.databases.adopted ? "renamed" : "unchanged"}, ` +
      `${report.foldPaths.memorySystems + report.foldPaths.workspaces} Fold path row(s), ` +
      `${report.workspaces.renamed.length} workspace(s), ${formatBytes(report.junk.bytes)} of old backups and junk` +
      (dryRun ? "" : `; marker ${markerPath(roots)}`),
  );
  return { state: dryRun ? "planned" : "completed", signals, resumed, report };
}

/**
 * The pre-flight's one call. Converts when the gate says so, re-links a
 * converted instance's old home, and otherwise does nothing. Throws to stop
 * the boot when a step refuses, and after a dry run that found work.
 */
export async function runEasyInstanceConversionAtBoot(
  options: { env?: NodeJS.ProcessEnv; log?: ConversionLogger } = {},
): Promise<EasyConversionOutcome> {
  const env = options.env ?? process.env;
  const dryRun = env[EASY_CONVERSION_DRY_RUN_ENV]?.trim() === "1";
  const outcome = runEasyInstanceConversion({ env, dryRun, log: options.log });
  if (dryRun && outcome.state === "planned") {
    throw new EasyConversionRefusal(
      `dry run finished and nothing was changed; the boot stops here so nothing else touches the unconverted tree. Unset ${EASY_CONVERSION_DRY_RUN_ENV} to convert.`,
    );
  }
  return outcome;
}
