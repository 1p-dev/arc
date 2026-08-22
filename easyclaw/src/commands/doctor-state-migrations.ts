/**
 * Re-export barrel over infra/state-migrations.ts. Named doctor-* but NOT part of
 * the doctor command, which was disabled in 002d343cf: this outlives the
 * disablement. doctor-config-preflight.ts imports autoMigrateLegacyStateDir from
 * here DYNAMICALLY, and preflight runs from cli/program/config-guard.ts on the
 * invalid-config startup path, so legacy state-directory migration still happens
 * there. Do not delete it with the doctor tree.
 */
export type { LegacyStateDetection } from "../infra/state-migrations.js";
export {
  autoMigrateLegacyStateDir,
  autoMigrateLegacyAgentDir,
  autoMigrateLegacyState,
  detectLegacyStateMigrations,
  migrateLegacyAgentDir,
  resetAutoMigrateLegacyStateDirForTest,
  resetAutoMigrateLegacyAgentDirForTest,
  resetAutoMigrateLegacyStateForTest,
  runLegacyStateMigrations,
} from "../infra/state-migrations.js";
