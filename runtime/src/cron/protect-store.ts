/**
 * The scheduler's store, out of agents' file tools wherever it is. The default
 * folder, `<state>/cron`, is on the protected list itself
 * (infra/agent-protected-path.ts); a `cron.store` the operator moved is
 * registered here when the gateway builds its cron service: the store, its
 * backup and its run logs. A job's `writtenBy`, `payload.origin` and
 * `createdBy` are the gateway's to stamp, so an agent changes a job through the
 * cron tool only.
 */

import path from "node:path";
import { registerAgentProtectedPath } from "../infra/agent-protected-path.js";

const LABEL = "scheduled jobs store";

let releaseRegistered: (() => void) | undefined;

/** Protect the store the cron service now uses, in place of the one registered before (a config reload rebuilds it). */
export function protectCronStoreFromAgentFileTools(storePath: string): void {
  releaseRegistered?.();
  const releases = [
    registerAgentProtectedPath({ path: storePath, kind: "file", label: LABEL }),
    registerAgentProtectedPath({ path: `${storePath}.bak`, kind: "file", label: LABEL }),
    registerAgentProtectedPath({ path: path.join(path.dirname(storePath), "runs"), kind: "tree", label: LABEL }),
  ];
  releaseRegistered = () => {
    for (const release of releases) {
      release();
    }
    releaseRegistered = undefined;
  };
}

export const __testing = {
  release: () => releaseRegistered?.(),
};
