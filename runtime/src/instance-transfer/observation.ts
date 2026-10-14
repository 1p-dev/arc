import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { LIMITS, type TransferEvent, type TransferStatus } from "./contract.js";
import type { InstanceTransferPorts } from "./ports.js";
import { projectStatus, type TransferStore } from "./store.js";
import { digest } from "./validation.js";
type Progress = { at: number; fraction: number };
const progress = resolveGlobalSingleton<WeakMap<DatabaseSync, Map<string, Progress>>>(
  Symbol.for("player-one.instance-transfer.progress"),
  () => new WeakMap(),
);
const log = createSubsystemLogger("instance-transfer");
export function observe(
  ports: Pick<InstanceTransferPorts, "onEvent" | "now">,
  store: TransferStore,
  setId: string,
  type: TransferEvent["type"],
  snapshot?: () => TransferStatus,
): void {
  let states = progress.get(store.db);
  if (!states) {
    states = new Map();
    progress.set(store.db, states);
  }
  const now = (ports.now ?? Date.now)();
  const previous = states.get(setId);
  if (type === "fetching" && previous && now - previous.at < LIMITS.progressMs) {
    return;
  }
  let projected: TransferStatus;
  try {
    if (snapshot) {
      projected = snapshot();
    } else {
      const row = store.get(setId);
      if (!row) {
        return;
      }
      projected = projectStatus(row, store.files(setId));
    }
  } catch {
    // This also runs from the background job's failure boundary. A broken store
    // must not make reporting that failure reject an otherwise contained promise.
    log.warn(`evt=instance_transfer_state_unavailable transfer=${digest(setId).slice(0, 12)}`);
    return;
  }
  if (type === "fetching" || (type === "recovered" && projected.state === "fetching")) {
    const fraction = Math.max(
      projected.bytesTotal ? projected.bytesDone / projected.bytesTotal : 0,
      projected.filesTotal ? (projected.filesDone + projected.filesFailed) / projected.filesTotal : 0,
    );
    if (type === "fetching" && previous && fraction - previous.fraction < LIMITS.progressFraction) {
      return;
    }
    states.set(setId, { at: now, fraction });
  } else if (type === "arrived" || type === "failed" || type === "recovered") {
    states.delete(setId);
  }
  // An outbound set's offer and reference are for a consumer's status read, never an event.
  const { offer: _offer, ref: _ref, ...status } = projected;
  // No names, paths, peer ids, purpose text or caught errors enter the log.
  if (type !== "fetching") {
    log.info(`evt=instance_transfer_${type} transfer=${digest(setId).slice(0, 12)} direction=${status.direction}`);
  }
  try {
    void Promise.resolve(
      ports.onEvent({
        ...status,
        files: status.files
          .filter((file) => file.state === "failed" || file.outcome === "skipped_identical")
          .map(({ publishedRef: _ref, ...file }) => file),
        type,
      }),
    ).catch(() => {
      log.warn(`evt=instance_transfer_observer_failed transfer=${digest(setId).slice(0, 12)}`);
    });
  } catch {
    log.warn(`evt=instance_transfer_observer_failed transfer=${digest(setId).slice(0, 12)}`);
  }
}
export function logRefusal(reason: string): void {
  log.info(`evt=instance_transfer_refused reason=${reason}`);
}
