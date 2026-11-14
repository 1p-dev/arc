/**
 * The scheduler's store, out of agents' file tools wherever it is. The default
 * folder, `<state>/cron`, is on the protected list itself
 * (infra/agent-protected-path.ts); a `cron.store` the operator moved is
 * registered here when the gateway builds its cron service: the store, its
 * backup and its run logs. A job's `writtenBy`, `payload.origin` and
 * `createdBy` are the gateway's to stamp, so an agent changes a job through the
 * cron tool only, and only the operator moves the store (cron/store-move-guard.ts).
 */

import path from "node:path";
import { registerAgentProtectedPath } from "../infra/agent-protected-path.js";

const LABEL = "scheduled jobs store";

/** Every store this process has used. A place the store moved away from stays protected: it may be moved back. */
const protectedStores = new Map<string, () => void>();

/** Protect the store the cron service now uses (a config reload rebuilds the service). */
export function protectCronStoreFromAgentFileTools(storePath: string): void {
  if (protectedStores.has(storePath)) {
    return;
  }
  const releases = [
    registerAgentProtectedPath({ path: storePath, kind: "file", label: LABEL }),
    registerAgentProtectedPath({ path: `${storePath}.bak`, kind: "file", label: LABEL }),
    registerAgentProtectedPath({ path: path.join(path.dirname(storePath), "runs"), kind: "tree", label: LABEL }),
  ];
  protectedStores.set(storePath, () => {
    for (const release of releases) {
      release();
    }
  });
}

export const __testing = {
  release(): void {
    for (const release of protectedStores.values()) {
      release();
    }
    protectedStores.clear();
  },
};
