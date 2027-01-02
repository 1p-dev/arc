import { useCallback, useEffect, useReducer, useRef, type Dispatch } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { BackupRpcError, describeBackupError, useBackupApi, type ImportResolutionV7 } from "@/gateway/backupApi";
import type { ReauthProof } from "@/gateway/backupContracts";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useWakeLock } from "@/hooks/useWakeLock";
import { uploadWorkspaceFileHttp, type UploadCheckpoint } from "@/lib/chat-attachment-store";
import { readDrop } from "./part-reader";
import {
  initialRestoreState,
  nextUploadKey,
  restoreReducer,
  totalDroppedBytes,
  type RestoreAction,
  type RestoreIntent,
  type RestoreState,
} from "./restore-state";

/** How often the Restore tab asks the runtime where an import is. */
const STATUS_POLL_MS = 2000;
const SETTLED_POLL_MS = 10_000;

const CHECKPOINT_STORE = "player-one.backup-upload.";

function checkpointKey(importId: string, partKey: string, bytes: number): string {
  return `${CHECKPOINT_STORE}${importId}:${partKey}:${bytes}`;
}

function loadCheckpoint(key: string): UploadCheckpoint | undefined {
  try {
    const raw = window.sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as UploadCheckpoint) : undefined;
  } catch {
    return undefined;
  }
}

function saveCheckpoint(key: string, checkpoint: UploadCheckpoint | null): void {
  try {
    if (checkpoint) window.sessionStorage.setItem(key, JSON.stringify(checkpoint));
    else window.sessionStorage.removeItem(key);
  } catch {
    // Private windows refuse storage; resuming after a reload is then lost, nothing else.
  }
}

export interface RestoreFlow {
  state: RestoreState;
  dispatch: Dispatch<RestoreAction>;
  /** Read and accept dropped or chosen files. */
  addFiles: (files: readonly File[]) => Promise<void>;
  /** Check a passphrase against the backup's `age` header before the upload. */
  unlock: (passphrase: string) => Promise<void>;
  pause: () => void;
  resume: () => void;
  /** Stop, forget the files and cancel the import on the runtime. */
  reset: () => Promise<void>;
  /** Clears the import from the page and its address, and leaves it on the runtime as it is. */
  close: () => void;
  /**
   * Ask the runtime where the import is now, without waiting for the next
   * poll: after a press that moves it (Import, Check again, the passphrase),
   * so the tab changes under the operator's finger and not ten seconds later.
   */
  refreshStatus: () => Promise<void>;
  /** The operator confirmed a pull's summary: `backup.pull.confirm`, then the parts move. */
  confirmPull: () => Promise<void>;
  /** Run the check (the preview) again after it stopped. */
  checkAgain: () => Promise<void>;
  /** Restore everything (a full restore on a fresh instance), after the re-check. */
  restoreEverything: (reauth: ReauthProof) => Promise<boolean>;
  goLive: () => Promise<void>;
}

/**
 * The Restore tab's controller: the reducer in restore-state.ts plus the side
 * effects (import creation, the chunked upload, the unlock, polling, preview,
 * restore, Go live). The pull panel drives its half by dispatching `pull/*`
 * actions on the same reducer; everything after the parts arrive is shared.
 */
export function useRestoreFlow({
  intent,
  importId: openedImportId,
  onImportId,
}: {
  intent: RestoreIntent;
  /** `?import=<id>`: open an import where it is. */
  importId: string | null;
  /** Tells the tab which import to put in the URL. */
  onImportId?: (importId: string | null) => void;
}): RestoreFlow {
  const api = useBackupApi();
  const gateway = useGateway();
  const { status: connection } = useGatewayStatus();
  const [state, dispatch] = useReducer(restoreReducer, intent, initialRestoreState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const uploadAbort = useRef<AbortController | null>(null);
  const creatingImport = useRef(false);
  const previewRequested = useRef<string | null>(null);

  // The route decides the intent; sync only when the route's intent prop changes
  // so `merge/open` stays open rather than snapping back to `"restore"`, while
  // moving between `/restore` and `/restore/chosen` still follows the route.
  const prevIntent = useRef(intent);
  useEffect(() => {
    if (prevIntent.current === intent) return;
    prevIntent.current = intent;
    dispatch({ type: "intent", intent });
  }, [intent]);

  // `?import=<id>` lands on that import's current state.
  useEffect(() => {
    if (openedImportId && openedImportId !== stateRef.current.importId) {
      dispatch({ type: "import/opened", importId: openedImportId });
    }
  }, [openedImportId]);

  useEffect(() => {
    onImportId?.(state.importId);
  }, [onImportId, state.importId]);

  const addFiles = useCallback(async (files: readonly File[]) => {
    if (files.length === 0) return;
    dispatch({ type: "files/reading" });
    const read = await readDrop(files);
    dispatch({ type: "files/read", ...read });
  }, []);

  // Create the import once there are parts of one backup to send.
  useEffect(() => {
    if (state.importId || state.source === "pull" || state.parts.length === 0 || state.otherParts.length > 0) return;
    if (creatingImport.current) return;
    creatingImport.current = true;
    api
      .createImport({ expectedBytes: totalDroppedBytes(state), source: "upload" })
      .then((created) => dispatch({ type: "import/created", importId: created.importId, freeBytes: created.freeBytes, source: "upload" }))
      .catch((err: unknown) => dispatch({ type: "failed", message: describeBackupError(err) }))
      .finally(() => {
        creatingImport.current = false;
      });
  }, [api, state]);

  // The runtime's word on the import, now. A refusal is left to the poll,
  // which says what it finds and keeps asking.
  const refreshStatus = useCallback(async () => {
    const importId = stateRef.current.importId;
    if (!importId) return;
    const status = await api.importStatus(importId).catch(() => null);
    if (status && stateRef.current.importId === importId) dispatch({ type: "server/status", status });
  }, [api]);

  const unlock = useCallback(
    async (passphrase: string) => {
      const current = stateRef.current;
      if (!current.importId) return;
      const header = current.parts.find((part) => part.ageHeaderBase64)?.ageHeaderBase64 ?? undefined;
      dispatch({ type: "unlock/start" });
      try {
        await api.unlockImport({ importId: current.importId, passphrase, ...(header ? { ageHeaderBase64: header } : {}) });
        dispatch({ type: "unlock/ok" });
        // Carry on at once: an import that waited only for the passphrase (a
        // restart forgot it) is checked again without waiting for the next poll.
        previewRequested.current = null;
        await refreshStatus();
      } catch (err) {
        if (err instanceof BackupRpcError && err.code === "wrong_passphrase") dispatch({ type: "unlock/wrong" });
        else dispatch({ type: "unlock/error", message: describeBackupError(err) });
      }
    },
    [api, refreshStatus],
  );

  // Send the next part: the last part first, then in order; one at a time.
  // `nextUploadKey` is null whenever nothing may be sent (locked, too big,
  // two backups, paused, or a part already on its way).
  const nextKey = nextUploadKey(state);
  useEffect(() => {
    if (!nextKey) return;
    const current = stateRef.current;
    const importId = current.importId;
    if (!importId) return;
    const part = current.parts.find((p) => p.key === nextKey);
    const file = part?.file ?? (current.manifest?.key === nextKey ? current.manifest.file : null);
    if (!file) return;
    const storeKey = checkpointKey(importId, nextKey, file.size);
    const controller = new AbortController();
    uploadAbort.current = controller;
    dispatch({ type: "upload/state", key: nextKey, state: "uploading" });
    uploadWorkspaceFileHttp(gateway, {
      target: { type: "backup-import", importId, filename: nextKey },
      file,
      signal: controller.signal,
      checkpoint: loadCheckpoint(storeKey),
      onCheckpoint: (checkpoint) => saveCheckpoint(storeKey, checkpoint),
      onProgress: (info) => dispatch({ type: "upload/progress", key: nextKey, bytesDone: info.loaded }),
      // A pause keeps the server's session so the part resumes where it stopped.
      preserveSessionOnAbort: true,
    })
      .then(() => {
        saveCheckpoint(storeKey, null);
        dispatch({ type: "upload/state", key: nextKey, state: "done" });
      })
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === "AbortError") {
          dispatch({ type: "upload/state", key: nextKey, state: stateRef.current.paused ? "paused" : "queued" });
          return;
        }
        dispatch({ type: "upload/state", key: nextKey, state: "failed", error: describeBackupError(err) });
      })
      .finally(() => {
        if (uploadAbort.current === controller) uploadAbort.current = null;
      });
    // One upload per key: the effect re-runs only when the next key changes.
  }, [gateway, nextKey]);

  const pause = useCallback(() => {
    dispatch({ type: "upload/pause" });
    uploadAbort.current?.abort();
  }, []);

  const resume = useCallback(() => dispatch({ type: "upload/resume" }), []);

  // Poll the import. Fast while something moves, slow once it waits on the operator.
  const importId = state.importId;
  const settled =
    state.phase === "done" ||
    state.phase === "preview" ||
    state.phase === "merge" ||
    state.phase === "instanceInUse" ||
    state.phase === "checkFailed";
  // An opened import (`?import=`) is polled from idle too, until it says where it is.
  const stopped = state.phase === "failed" || state.server?.status === "cancelled";
  const pollGenRef = useRef(0);
  const pollImportStatus = useCallback(() => {
    if (!importId) return;
    const gen = pollGenRef.current;
    void api.importStatus(importId).then(
      (status) => {
        if (pollGenRef.current === gen) dispatch({ type: "server/status", status });
      },
      (err: unknown) => {
        if (pollGenRef.current !== gen) return;
        if (err instanceof BackupRpcError && err.code === "not_found") {
          dispatch({ type: "failed", message: "This import no longer exists. Drop the files again to start over." });
        }
        // No answer at all: the runtime may be restarting; the connection
        // status below says so, and the next tick asks again.
      },
    );
  }, [api, importId]);

  useEffect(() => {
    pollGenRef.current += 1;
    if (!importId || stopped) return;
    pollImportStatus();
    return () => {
      pollGenRef.current += 1;
    };
  }, [importId, pollImportStatus, stopped]);

  // While an upload, pull, preview, restore, or restart is actively moving
  // (`!settled`), `importStatus` drives transitions such as triggering
  // `previewImport` once the runtime marks the import `staged`. Keep polling
  // while hidden until settled; once settled (waiting on the operator), pause
  // while hidden and catch up on show.
  const keepPollingHidden = Boolean(importId) && !stopped && !settled;
  useEffect(() => {
    if (!keepPollingHidden) return;
    const timer = window.setInterval(pollImportStatus, STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [keepPollingHidden, pollImportStatus]);

  useVisiblePolling(
    pollImportStatus,
    Boolean(importId) && !stopped && settled,
    SETTLED_POLL_MS,
  );

  // The one restart: the connection drops while restoring (or after a Go live
  // that restarts Arc) and comes back.
  useEffect(() => {
    const current = stateRef.current;
    if (connection === "connected") {
      if (current.connectionLost) {
        const refreshAfterGoLive = current.goLive.restarting;
        dispatch({ type: "server/back" });
        if (refreshAfterGoLive) void refreshStatus();
      }
      return;
    }
    if (current.phase === "restoring" || current.phase === "restarting" || current.goLive.restarting) {
      dispatch({ type: "server/lost" });
    }
  }, [connection, state.goLive.restarting, refreshStatus]);

  // Catch a quick Go live restart even if the socket drops and reconnects
  // before React renders the intermediate status through `useGatewayStatus`.
  useEffect(() => {
    if (!state.goLive.restarting || typeof gateway.onStatus !== "function") return;
    let sawDrop = stateRef.current.connectionLost;
    const connIdBefore = gateway.serverInfo?.connId ?? null;
    const bootMsBefore = gateway.snapshot?.bootedAtMs ?? null;
    return gateway.onStatus((next) => {
      if (next !== "connected") {
        sawDrop = true;
        if (!stateRef.current.connectionLost) dispatch({ type: "server/lost" });
        return;
      }
      const reconnected =
        sawDrop ||
        stateRef.current.connectionLost ||
        (connIdBefore !== null && gateway.serverInfo?.connId != null && gateway.serverInfo.connId !== connIdBefore) ||
        (bootMsBefore !== null && gateway.snapshot?.bootedAtMs != null && gateway.snapshot.bootedAtMs !== bootMsBefore);
      if (reconnected && stateRef.current.goLive.restarting) {
        dispatch({ type: "server/back" });
        void refreshStatus();
      }
    });
  }, [gateway, refreshStatus, state.goLive.restarting]);

  // Every part is in: check it (the preview runs in the background on the runtime).
  // Not while the runtime holds no passphrase: the check would only stop on it.
  const staged =
    state.server?.status === "staged" && !state.server.preview && state.server.errorCode !== "passphrase_required";
  useEffect(() => {
    if (!staged || !importId || previewRequested.current === importId) return;
    previewRequested.current = importId;
    api.previewImport(importId).catch((err: unknown) => dispatch({ type: "failed", message: describeBackupError(err) }));
  }, [api, importId, staged]);

  const checkAgain = useCallback(async () => {
    const current = stateRef.current;
    if (!current.importId) return;
    previewRequested.current = current.importId;
    try {
      await api.previewImport(current.importId);
      // The import is previewing now; say so without waiting for the next poll.
      await refreshStatus();
    } catch (err) {
      dispatch({ type: "failed", message: describeBackupError(err) });
    }
  }, [api, refreshStatus]);

  const restoreEverything = useCallback(
    async (reauth: ReauthProof) => {
      const current = stateRef.current;
      if (!current.importId) return false;
      // The backup's version of everything wins. On a fresh instance the only
      // clashes are its built-in items, which a full restore replaces in any
      // case (Engram's excepted), as the review listed before this press.
      const resolution: ImportResolutionV7 = {
        defaultCollision: "overwrite",
        missingDeps: "skip",
        selection: { mode: "all", except: [] },
      };
      try {
        const plan = await api.planImport({ importId: current.importId, resolution });
        await api.applyImport({ importId: current.importId, resolution, planDigest: plan.planDigest, reauth });
        // The apply runs on the runtime; show it running now.
        await refreshStatus();
        return true;
      } catch (err) {
        dispatch({ type: "failed", message: describeBackupError(err) });
        return false;
      }
    },
    [api, refreshStatus],
  );

  const confirmPull = useCallback(async () => {
    const current = stateRef.current;
    if (!current.importId) return;
    try {
      await api.confirmPull({ importId: current.importId });
      dispatch({ type: "pull/confirmed" });
    } catch (err) {
      dispatch({ type: "failed", message: describeBackupError(err) });
    }
  }, [api]);

  const goLive = useCallback(async () => {
    const current = stateRef.current;
    if (!current.importId) return;
    dispatch({ type: "golive/start" });
    try {
      const answer = await api.goLive(current.importId);
      dispatch({
        type: "golive/done",
        enabled: answer.enabled,
        failed: Array.isArray(answer.failed) ? answer.failed : [],
        restarting: answer.restarting === true,
      });
    } catch (err) {
      dispatch({ type: "golive/failed", message: describeBackupError(err) });
      throw err;
    }
    // Pull the runtime's updated checklist and hold right away, without waiting
    // for the next poll. Kept outside the try so a refresh error (e.g. while
    // restarting) never undoes a Go live that already succeeded.
    await refreshStatus();
  }, [api, refreshStatus]);

  const close = useCallback(() => {
    const current = stateRef.current;
    uploadAbort.current?.abort();
    for (const key of Object.keys(current.uploads)) {
      const file = current.parts.find((part) => part.key === key)?.file ?? current.manifest?.file;
      if (current.importId && file) saveCheckpoint(checkpointKey(current.importId, key, file.size), null);
    }
    previewRequested.current = null;
    dispatch({ type: "reset" });
    onImportId?.(null);
  }, [onImportId]);

  const reset = useCallback(async () => {
    const { importId: leaving, phase } = stateRef.current;
    close();
    if (leaving && phase !== "done") {
      await api.cancelImport(leaving).catch(() => undefined);
    }
  }, [api, close]);

  // Keep the screen awake while parts move or the restore runs: a phone that
  // sleeps mid-upload stops sending.
  const busy = state.phase === "uploading" || state.phase === "pulling" || state.phase === "restoring" || state.phase === "restarting";
  useWakeLock(busy);

  // The browser drives the upload queue, so closing the tab stops it. A pull
  // runs on the runtime and needs no warning.
  const uploading = state.source === "upload" && Object.values(state.uploads).some((u) => u.state === "uploading" || u.state === "queued");
  useEffect(() => {
    if (!uploading || !state.importId) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state.importId, uploading]);

  return { state, dispatch, addFiles, unlock, pause, resume, reset, close, confirmPull, checkAgain, refreshStatus, restoreEverything, goLive };
}
