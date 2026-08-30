import { getDb } from "easy/plugin-sdk/easy-orchestration-db";
import { createFlowBuild, type CreateFlowBuildParams } from "easy/plugin-sdk/easy-flowdown";
import {
  registerFlowTriggerStatesForFlow,
  type FlowTriggerRuntimeState,
} from "easy/plugin-sdk/easy-flowdown-tools";

/**
 * Commit an accepted build and its complete trigger-state replacement as one
 * SQLite unit. Listing can hydrate missing trigger rows as active, so exposing
 * the build before every trigger row exists is unsafe.
 */
export function commitFlowBuildAndTriggerState<TBuild, TTriggers>(
  createBuild: () => TBuild,
  registerTriggers: (build: TBuild) => TTriggers,
): { build: TBuild; triggers: TTriggers } {
  const db = getDb();
  db.exec("SAVEPOINT flow_build_and_triggers");
  try {
    const build = createBuild();
    const triggers = registerTriggers(build);
    db.exec("RELEASE SAVEPOINT flow_build_and_triggers");
    return { build, triggers };
  } catch (error) {
    try {
      db.exec("ROLLBACK TO SAVEPOINT flow_build_and_triggers");
      db.exec("RELEASE SAVEPOINT flow_build_and_triggers");
    } catch {
      // Preserve the original registration error. SQLite will also roll an
      // uncommitted savepoint back when the connection closes.
    }
    throw error;
  }
}

export function commitAcceptedFlowBuild(params: {
  build: CreateFlowBuildParams;
  triggers: {
    workspaceId: string;
    flowName: string;
    flowPath: string;
    state?: FlowTriggerRuntimeState;
  };
}) {
  return commitFlowBuildAndTriggerState(
    () => createFlowBuild({
      ...params.build,
      // acceptedAt is evidence time. Ordering is allocated independently by
      // createFlowBuild.acceptedRevision, so imported future timestamps cannot
      // push live readiness into the future.
      acceptedAt: new Date().toISOString(),
      acceptedRevision: undefined,
    }),
    (build) => registerFlowTriggerStatesForFlow({
      ...params.triggers,
      acceptedBuild: build,
    }),
  );
}
