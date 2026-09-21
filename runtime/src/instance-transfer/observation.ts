import { createSubsystemLogger } from "../logging/subsystem.js";
import type { TransferEvent, TransferStatus } from "./contract.js";
import type { InstanceTransferPorts } from "./ports.js";
import { projectStatus, type TransferStore } from "./store.js";
import { digest } from "./validation.js";
const log = createSubsystemLogger("instance-transfer");
export function observe(
  ports: Pick<InstanceTransferPorts, "onEvent">,
  store: TransferStore,
  setId: string,
  type: TransferEvent["type"],
): void {
  let projected: TransferStatus;
  try {
    const row = store.get(setId);
    if (!row) {
      return;
    }
    projected = projectStatus(row, store.files(setId));
  } catch {
    // This also runs from the background job's failure boundary. A broken store
    // must not make reporting that failure reject an otherwise contained promise.
    log.warn(`evt=instance_transfer_state_unavailable transfer=${digest(setId).slice(0, 12)}`);
    return;
  }
  const { state: _, ...status } = projected;
  // No names, paths, peer ids, purpose text or caught errors enter the log.
  if (type !== "fetching") {
    log.info(`evt=instance_transfer_${type} transfer=${digest(setId).slice(0, 12)} direction=${status.direction}`);
  }
  try {
    ports.onEvent({ ...status, files: status.files.map(({ publishedRef: _ref, ...file }) => file), type });
  } catch {
    log.warn(`evt=instance_transfer_observer_failed transfer=${digest(setId).slice(0, 12)}`);
  }
}
export function logRefusal(reason: string): void {
  log.info(`evt=instance_transfer_refused reason=${reason}`);
}
