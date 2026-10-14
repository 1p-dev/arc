/**
 * Re-export barrel over infra/state-migrations.ts. Named doctor-* but NOT part of
 * the doctor command, which was disabled in 002d343cf: this outlives the
 * disablement.
 */
export type { LegacyStateDetection } from "../infra/state-migrations.js";
export {
  autoMigrateLegacyAgentDir,
  autoMigrateLegacyState,
  detectLegacyStateMigrations,
  migrateLegacyAgentDir,
  resetAutoMigrateLegacyAgentDirForTest,
  resetAutoMigrateLegacyStateForTest,
  runLegacyStateMigrations,
} from "../infra/state-migrations.js";
