/**
 * Host CLI commands for the Backups engine (`05-export.md`, D-1207):
 *
 *   1p backup export [--secrets] [--for move|file] [--out <dir>] [--wait] [--json]
 *   1p backup export status <id> [--wait] [--json]
 *   1p backup move-code <id> [--json]
 *
 * All three call the local gateway over the local host-CLI operator connection
 * (`backup.export.hostStart`, `backup.export.status`, `backup.move.issueToVault`).
 *
 * Security invariants:
 * - No secret value (passphrase or move code) ever crosses the WebSocket or reaches
 *   stdout/stderr, even with `--json` or on error. Codes are minted server-side into
 *   the operator's Vault, and this CLI prints only Vault item titles and opaque refs.
 * - No download link (`downloadUrl`, `manifestUrl`, `bundleUrl`, `serveToken`) ever
 *   appears in CLI output; `--for file --out <dir>` writes encrypted `.zip.age` parts
 *   on the server side directly into the validated 0700 `--out` dir with mode 0600.
 */

import path from "node:path";
import { scrubBackupStatusText } from "../backup/status-tool.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withTimeout } from "../infra/timeout.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { askLocalGateway, type AskGateway } from "./agents.delete-gateway.js";

const DEFAULT_GATEWAY_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

export type BackupExportCliDeps = {
  loadConfig?: () => PlayerOneConfig;
  askGateway?: AskGateway;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
};

export type BackupExportStartOptions = {
  secrets?: boolean;
  for?: string;
  out?: string;
  wait?: boolean;
  json?: boolean;
};

export type BackupExportStatusOptions = {
  exportId: string;
  wait?: boolean;
  json?: boolean;
};

export type BackupMoveCodeOptions = {
  exportId: string;
  json?: boolean;
};

export type SafeVaultRefView = {
  vaultRef: string;
  title: string;
  expiresAt?: string;
};

export type SafeExportStatusView = {
  exportId: string;
  status: string;
  phase: string;
  mode: string | null;
  partsReady: number;
  partsTotal: number | null;
  includesSecrets: boolean;
  error: string | null;
  delivery?: {
    target: "move" | "file";
    state: "pending" | "ready" | "failed";
    unlockCode?: SafeVaultRefView;
    moveCode?: SafeVaultRefView;
    folder?: string;
    writtenFiles?: string[];
    error?: string | null;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? scrubBackupStatusText(value.trim()) : undefined;
}

function readVaultRefView(raw: unknown): SafeVaultRefView | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const vaultRef = safeString(raw.vaultRef);
  const title = safeString(raw.title);
  if (!vaultRef || !title) {
    return undefined;
  }
  const expiresAt = safeString(raw.expiresAt);
  return { vaultRef, title, ...(expiresAt ? { expiresAt } : {}) };
}

/** Projects `backup.export.status` strictly field-by-field, stripping every serve link and token. */
export function sanitizeExportStatus(exportId: string, raw: unknown): SafeExportStatusView {
  const obj = isRecord(raw) ? raw : {};
  const exp = isRecord(obj.export) ? obj.export : {};
  const flags = isRecord(exp.flags) ? exp.flags : {};
  const parts = Array.isArray(obj.parts) ? obj.parts : [];
  const partsReady =
    typeof obj.partsOffered === "number"
      ? obj.partsOffered
      : parts.filter((part) => isRecord(part) && part.state === "ready").length;
  const partsTotal = typeof exp.partCount === "number" ? exp.partCount : parts.length > 0 ? parts.length : null;
  const rawDelivery = isRecord(exp.agentDelivery) ? exp.agentDelivery : null;
  let delivery: SafeExportStatusView["delivery"];
  if (
    rawDelivery &&
    (rawDelivery.target === "move" || rawDelivery.target === "file") &&
    (rawDelivery.state === "pending" || rawDelivery.state === "ready" || rawDelivery.state === "failed")
  ) {
    const unlockRef = safeString(rawDelivery.unlockCodeRef);
    const unlockTitle = safeString(rawDelivery.unlockCodeTitle);
    const moveRef = safeString(rawDelivery.moveCodeRef);
    const moveTitle = safeString(rawDelivery.moveCodeTitle);
    const moveExpires = safeString(rawDelivery.moveCodeExpiresAt);
    const folder = typeof rawDelivery.folder === "string" ? scrubBackupStatusText(rawDelivery.folder) : undefined;
    const writtenFiles = Array.isArray(rawDelivery.writtenFiles)
      ? rawDelivery.writtenFiles
          .filter((item): item is string => typeof item === "string")
          .map((item) => scrubBackupStatusText(item))
      : undefined;
    const errText = safeString(rawDelivery.error);
    delivery = {
      target: rawDelivery.target,
      state: rawDelivery.state,
      ...(unlockRef && unlockTitle ? { unlockCode: { vaultRef: unlockRef, title: unlockTitle } } : {}),
      ...(moveRef && moveTitle
        ? { moveCode: { vaultRef: moveRef, title: moveTitle, ...(moveExpires ? { expiresAt: moveExpires } : {}) } }
        : {}),
      ...(folder !== undefined ? { folder } : {}),
      ...(writtenFiles ? { writtenFiles } : {}),
      ...(errText ? { error: errText } : {}),
    };
  }
  const errorText = safeString(obj.error) ?? safeString(exp.error) ?? null;
  return {
    exportId,
    status: safeString(exp.status) ?? safeString(obj.phase) ?? "unknown",
    phase: safeString(obj.phase) ?? "unknown",
    mode: typeof obj.mode === "string" ? obj.mode : null,
    partsReady,
    partsTotal,
    includesSecrets: flags.includeSecrets === true, // secret-scan-ok: a boolean flag name
    error: errorText,
    ...(delivery ? { delivery } : {}),
  };
}

function isStatusSettled(status: SafeExportStatusView): boolean {
  if (status.phase === "failed" || status.status === "failed" || status.status === "expired") {
    return true;
  }
  if (status.phase === "done" || status.status === "ready") {
    return !status.delivery || status.delivery.state !== "pending";
  }
  return false;
}

function sleepSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function pollExportStatus(
  config: PlayerOneConfig,
  exportId: string,
  askGateway: AskGateway,
  deps: BackupExportCliDeps,
): Promise<SafeExportStatusView> {
  const intervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  return await withTimeout(
    async (signal) => {
      while (true) {
        const raw = await askGateway({
          config,
          method: "backup.export.status",
          params: { exportId },
          timeoutMs: DEFAULT_GATEWAY_TIMEOUT_MS,
        });
        const view = sanitizeExportStatus(exportId, raw);
        if (isStatusSettled(view)) {
          return view;
        }
        await sleepSignal(intervalMs, signal);
      }
    },
    { timeoutMs, label: `backup export status ${exportId}` },
  );
}

function printStatusLines(runtime: RuntimeEnv, view: SafeExportStatusView): void {
  const parts =
    view.partsTotal !== null ? `${view.partsReady} of ${view.partsTotal} parts` : `${view.partsReady} parts ready`;
  runtime.log(`Export: ${view.exportId}`);
  runtime.log(`Status: ${view.status} (phase: ${view.phase}, ${parts})`);
  if (view.delivery?.unlockCode) {
    runtime.log(`Unlock code in Vault: "${view.delivery.unlockCode.title}"`);
  }
  if (view.delivery?.moveCode) {
    const exp = view.delivery.moveCode.expiresAt ? ` (expires ${view.delivery.moveCode.expiresAt})` : "";
    runtime.log(`Move code in Vault: "${view.delivery.moveCode.title}"${exp}`);
  }
  if (view.delivery?.folder && view.delivery.writtenFiles?.length) {
    runtime.log(`Files written under ${view.delivery.folder}: ${view.delivery.writtenFiles.join(", ")}`);
  }
  if (view.delivery?.error) {
    runtime.log(`Delivery error: ${view.delivery.error}`);
  } else if (view.error) {
    runtime.log(`Error: ${view.error}`);
  }
}

function sanitizeGatewayError(error: unknown): Error {
  return new Error(scrubBackupStatusText(formatErrorMessage(error)));
}

/** `1p backup export [--secrets] [--for move|file] [--out <dir>] [--wait] [--json]` */
export async function backupExportCommand(
  runtime: RuntimeEnv,
  opts: BackupExportStartOptions,
  deps: BackupExportCliDeps = {},
): Promise<Record<string, unknown>> {
  const rawFor = opts.for?.trim();
  const target: "move" | "file" =
    rawFor === undefined || rawFor === ""
      ? opts.out?.trim()
        ? "file"
        : "move"
      : rawFor === "move" || rawFor === "file"
        ? rawFor
        : (() => {
            throw new Error('--for must be "move" or "file".');
          })();

  if (target === "move" && opts.out?.trim()) {
    throw new Error("--out is only used with --for file; move and unlock codes are stored in the Arc Vault.");
  }
  if (target === "file" && !opts.out?.trim()) {
    throw new Error("--out <dir> is required with --for file.");
  }

  const outDir = opts.out?.trim() ? path.resolve(opts.out.trim()) : undefined;
  const config = (deps.loadConfig ?? loadConfig)();
  const askGateway = deps.askGateway ?? askLocalGateway;

  let rawResponse: unknown;
  try {
    rawResponse = await askGateway({
      config,
      method: "backup.export.hostStart",
      params: {
        for: target,
        includeSecrets: opts.secrets === true, // secret-scan-ok: a boolean flag name
        ...(outDir ? { outDir } : {}),
      },
      timeoutMs: DEFAULT_GATEWAY_TIMEOUT_MS,
    });
  } catch (error) {
    throw sanitizeGatewayError(error);
  }

  const resp = isRecord(rawResponse) ? rawResponse : {};
  const exportId = safeString(resp.exportId);
  if (!exportId) {
    throw new Error("Gateway returned no exportId.");
  }
  const unlockCode = readVaultRefView(resp.unlockCode);
  const startPayload: Record<string, unknown> = {
    exportId,
    status: safeString(resp.status) ?? "building",
    for: target,
    mode: safeString(resp.mode) ?? "wholeSet",
    includesSecrets: resp.includesSecrets === true, // secret-scan-ok: a boolean flag name
    encrypted: resp.encrypted === true,
    ...(unlockCode ? { unlockCode } : {}),
    ...(outDir ? { folder: outDir } : {}),
  };

  if (opts.wait) {
    let settled: SafeExportStatusView;
    try {
      settled = await pollExportStatus(config, exportId, askGateway, deps);
    } catch (error) {
      throw sanitizeGatewayError(error);
    }
    const merged: Record<string, unknown> = { ...startPayload, ...settled };
    if (opts.json) {
      writeRuntimeJson(runtime, merged);
    } else {
      printStatusLines(runtime, settled);
    }
    return merged;
  }

  if (opts.json) {
    writeRuntimeJson(runtime, startPayload);
  } else {
    runtime.log(`Export started: ${exportId} (for: ${target}, mode: wholeSet)`);
    if (unlockCode) {
      runtime.log(`Unlock code in Vault: "${unlockCode.title}"`);
    }
    runtime.log(`Follow progress with: 1p backup export status ${exportId} --wait`);
  }
  return startPayload;
}

/** `1p backup export status <id> [--wait] [--json]` */
export async function backupExportStatusCommand(
  runtime: RuntimeEnv,
  opts: BackupExportStatusOptions,
  deps: BackupExportCliDeps = {},
): Promise<SafeExportStatusView> {
  const exportId = opts.exportId.trim();
  if (!exportId) {
    throw new Error("Export id is required.");
  }
  const config = (deps.loadConfig ?? loadConfig)();
  const askGateway = deps.askGateway ?? askLocalGateway;
  let view: SafeExportStatusView;
  try {
    view = opts.wait
      ? await pollExportStatus(config, exportId, askGateway, deps)
      : sanitizeExportStatus(
          exportId,
          await askGateway({
            config,
            method: "backup.export.status",
            params: { exportId },
            timeoutMs: DEFAULT_GATEWAY_TIMEOUT_MS,
          }),
        );
  } catch (error) {
    throw sanitizeGatewayError(error);
  }
  if (opts.json) {
    writeRuntimeJson(runtime, view);
  } else {
    printStatusLines(runtime, view);
  }
  return view;
}

/** `1p backup move-code <id> [--json]` */
export async function backupMoveCodeCommand(
  runtime: RuntimeEnv,
  opts: BackupMoveCodeOptions,
  deps: BackupExportCliDeps = {},
): Promise<{ exportId: string; moveCode: SafeVaultRefView }> {
  const exportId = opts.exportId.trim();
  if (!exportId) {
    throw new Error("Export id is required.");
  }
  const config = (deps.loadConfig ?? loadConfig)();
  const askGateway = deps.askGateway ?? askLocalGateway;
  let rawResponse: unknown;
  try {
    rawResponse = await askGateway({
      config,
      method: "backup.move.issueToVault",
      params: { exportId },
      timeoutMs: DEFAULT_GATEWAY_TIMEOUT_MS,
    });
  } catch (error) {
    throw sanitizeGatewayError(error);
  }
  const resp = isRecord(rawResponse) ? rawResponse : {};
  const moveCode = readVaultRefView(resp.moveCode);
  if (!moveCode) {
    throw new Error("Gateway returned no Vault reference for the move code.");
  }
  const payload = { exportId, moveCode };
  if (opts.json) {
    writeRuntimeJson(runtime, payload);
  } else {
    runtime.log(`Export: ${exportId}`);
    const exp = moveCode.expiresAt ? ` (expires ${moveCode.expiresAt})` : "";
    runtime.log(`Move code in Vault: "${moveCode.title}"${exp}`);
    runtime.log("Open it in this Arc's Vault to copy it to the destination Arc.");
  }
  return payload;
}
