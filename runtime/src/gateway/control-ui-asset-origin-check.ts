/**
 * Whether the UI asset origin (control-ui-asset-origin.ts) is used right now.
 * Only once the origin has answered for this exact build's entry script does
 * index.html point at it; until then, and whenever a later check fails, the
 * gateway serves its own files and says why in one line. A CDN that is down,
 * holds another build or answers without CORS can never break the UI: the
 * worst it costs is the speed it was meant to add.
 */

import fs from "node:fs";
import path from "node:path";
import { sleepWithAbort } from "../infra/backoff.js";
import { isSetByStateDirDotEnv } from "../infra/dotenv.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";
import type { BootJobs } from "./boot-jobs.js";
import { assetIntegrity, integrityOf } from "./control-ui-asset-integrity.js";
import {
  findIndexHtmlEntryScript,
  resolveUiAssetOriginSetting,
  UI_ASSET_ORIGIN_ENV,
} from "./control-ui-asset-origin.js";
import type { ControlUiRootState } from "./control-ui.js";

/** How often a running gateway asks the origin again. */
export const UI_ASSET_ORIGIN_CHECK_INTERVAL_MS = 5 * 60_000;
/** How long one check waits for the origin's answer. */
export const UI_ASSET_ORIGIN_CHECK_TIMEOUT_MS = 5_000;
/**
 * The Origin the check sends. Module scripts load with `crossorigin`, so the
 * CDN must answer CORS for every install's origin; a CDN that only echoes the
 * request's Origin passes too, since it echoes this one as readily as any.
 */
export const UI_ASSET_ORIGIN_CHECK_REQUEST_ORIGIN = "https://ui-asset-origin-check.invalid";

/** The events this module logs, by their stable `evt=` names. */
export const UI_ASSET_ORIGIN_EVENTS = {
  /** the origin answered for this build: index.html now points at it (info). */
  active: "ui-asset-origin-active",
  /** the origin is not used, and why (warn, on each change of reason). */
  fallback: "ui-asset-origin-fallback",
  /** the setting is not an https origin alone and is ignored (warn, once at boot). */
  invalid: "ui-asset-origin-invalid",
  /** the environment's value came from the state dir's `.env`, not the host, and is ignored (warn, once at boot). */
  fromDotEnv: "ui-asset-origin-from-dotenv-ignored",
} as const;

export type UiAssetOriginCheckResult = { ok: true } | { ok: false; reason: string };

/**
 * The most the check reads of the entry script: past it the answer is not this build's, and reading stops there,
 * whatever the origin says its length is. The UI image's start script reads no more (40-player-one-ui-asset-origin.sh).
 */
export const UI_ASSET_ORIGIN_CHECK_MAX_BYTES = 16 * 1024 * 1024;

/** The body, read until it ends or passes `max` bytes; null when it passes, with the rest left unread. */
async function readBodyUpTo(res: Response, max: number): Promise<Uint8Array | null> {
  if (!res.body) {
    return new Uint8Array(0);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/**
 * One GET for the entry script. It must be a 200 (a redirect is not followed:
 * the browser would follow it, but then the CSP and the cache are another
 * host's), JavaScript (a module script with any other type is refused),
 * readable cross-origin, and byte for byte this gateway's own copy: its digest
 * must be `expectedIntegrity`, the one the page will carry on the tag.
 */
export async function checkUiAssetOrigin(params: {
  origin: string;
  entryPath: string;
  expectedIntegrity: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<UiAssetOriginCheckResult> {
  const timeout = AbortSignal.timeout(params.timeoutMs ?? UI_ASSET_ORIGIN_CHECK_TIMEOUT_MS);
  const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await params.fetchImpl(`${params.origin}${params.entryPath}`, {
      method: "GET",
      redirect: "manual",
      headers: { Origin: UI_ASSET_ORIGIN_CHECK_REQUEST_ORIGIN },
      signal,
    });
  } catch (error) {
    return { ok: false, reason: `no answer for ${params.entryPath}: ${formatErrorMessage(error)}` };
  }
  if (res.status !== 200) {
    return { ok: false, reason: `${params.entryPath} answered ${res.status}` };
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (!/javascript/i.test(contentType)) {
    return { ok: false, reason: `${params.entryPath} is not JavaScript (content-type "${contentType}")` };
  }
  const allowOrigin = res.headers.get("access-control-allow-origin")?.trim();
  if (allowOrigin !== "*" && allowOrigin !== UI_ASSET_ORIGIN_CHECK_REQUEST_ORIGIN) {
    return { ok: false, reason: `${params.entryPath} has no Access-Control-Allow-Origin: *` };
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > UI_ASSET_ORIGIN_CHECK_MAX_BYTES) {
    return { ok: false, reason: `${params.entryPath} is ${declared} bytes, more than any entry script` };
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await readBodyUpTo(res, UI_ASSET_ORIGIN_CHECK_MAX_BYTES);
  } catch (error) {
    return { ok: false, reason: `${params.entryPath} could not be read: ${formatErrorMessage(error)}` };
  }
  if (!bytes) {
    return {
      ok: false,
      reason: `${params.entryPath} is more than ${UI_ASSET_ORIGIN_CHECK_MAX_BYTES} bytes, more than any entry script`,
    };
  }
  if (integrityOf(bytes) !== params.expectedIntegrity) {
    return { ok: false, reason: `${params.entryPath} differs from this build's copy` };
  }
  return { ok: true };
}

/** What the index.html handler asks: the origin to point this document at, or null for the gateway's own files. */
export type UiAssetOriginGate = {
  originFor: (entryPath: string | null) => string | null;
};

export type UiAssetOriginMonitor = UiAssetOriginGate & {
  /** One check now. */
  checkNow: (signal?: AbortSignal) => Promise<void>;
  /** Check at once, then every interval, until `signal` aborts. Never rejects. */
  run: (signal: AbortSignal) => Promise<void>;
};

/** The build's entry script, by its path in index.html and the digest of this gateway's copy. */
export type UiAssetOriginEntry = { path: string; integrity: string };

export function createUiAssetOriginMonitor(deps: {
  origin: string;
  /** The entry script of the build on disk now; null when index.html names none or the file is not there. */
  readEntry: () => UiAssetOriginEntry | null;
  fetchImpl?: typeof fetch;
  log?: TaggedLogger;
  intervalMs?: number;
  timeoutMs?: number;
}): UiAssetOriginMonitor {
  const log = deps.log ?? createTaggedLogger(createSubsystemLogger("gateway/ui-asset-origin"), "ui-asset-origin");
  const fetchImpl = deps.fetchImpl ?? fetch;
  let verifiedEntry: string | null = null;
  // The last line logged, so a steady state says nothing every five minutes.
  let lastLogged: string | null = null;

  const settle = (entry: string | null, result: UiAssetOriginCheckResult) => {
    verifiedEntry = result.ok ? entry : null;
    const line = result.ok ? `active ${entry}` : `fallback ${result.reason}`;
    if (line === lastLogged) {
      return;
    }
    lastLogged = line;
    if (result.ok) {
      log.info({ evt: UI_ASSET_ORIGIN_EVENTS.active, origin: deps.origin, entry }, "serving UI assets from the origin");
    } else {
      log.warn(
        { evt: UI_ASSET_ORIGIN_EVENTS.fallback, origin: deps.origin },
        `serving UI assets from this gateway: ${result.reason}`,
      );
    }
  };

  const checkNow = async (signal?: AbortSignal) => {
    let entry: UiAssetOriginEntry | null;
    try {
      entry = deps.readEntry();
    } catch (error) {
      settle(null, { ok: false, reason: `index.html unreadable: ${formatErrorMessage(error)}` });
      return;
    }
    if (!entry) {
      settle(null, { ok: false, reason: "index.html has no module entry script under /assets/ in this bundle" });
      return;
    }
    const result = await checkUiAssetOrigin({
      origin: deps.origin,
      entryPath: entry.path,
      expectedIntegrity: entry.integrity,
      fetchImpl,
      signal,
      timeoutMs: deps.timeoutMs,
    });
    if (signal?.aborted) {
      return;
    }
    settle(entry.path, result);
  };

  const run = async (signal: AbortSignal) => {
    while (!signal.aborted) {
      await checkNow(signal);
      try {
        await sleepWithAbort(deps.intervalMs ?? UI_ASSET_ORIGIN_CHECK_INTERVAL_MS, signal);
      } catch {
        return;
      }
    }
  };

  return {
    // A document whose entry is not the one verified (a build replaced on disk since the last check) is served
    // from this gateway until the next check has asked for its own entry.
    originFor: (entryPath) => (entryPath !== null && entryPath === verifiedEntry ? deps.origin : null),
    checkNow,
    run,
  };
}

/**
 * At boot: the configured origin, if any, attached to a resolved dashboard root, with its check started as a
 * boot job (it stops when the gateway closes). Unset, invalid or with no root, the root is returned as it was, so
 * index.html is served exactly as before; an invalid value is said once.
 */
export function attachUiAssetOrigin(params: {
  root: ControlUiRootState | undefined;
  env: NodeJS.ProcessEnv;
  configValue: string | undefined;
  bootJobs: Pick<BootJobs, "start">;
  log?: TaggedLogger;
  fetchImpl?: typeof fetch;
  /** Whether a name came from the state dir's `.env` (infra/dotenv.ts); a test passes its own. */
  setByStateDirDotEnv?: (name: string) => boolean;
}): ControlUiRootState | undefined {
  const log = params.log ?? createTaggedLogger(createSubsystemLogger("gateway/ui-asset-origin"), "ui-asset-origin");
  // The origin decides which code runs in the operator's browser, so only the host's own environment sets it: a
  // value the state dir's `.env` supplied is dropped (the config twin, operator-only, still applies).
  let env = params.env;
  if ((params.setByStateDirDotEnv ?? isSetByStateDirDotEnv)(UI_ASSET_ORIGIN_ENV)) {
    env = { ...params.env, [UI_ASSET_ORIGIN_ENV]: undefined };
    log.warn(
      { evt: UI_ASSET_ORIGIN_EVENTS.fromDotEnv },
      `${UI_ASSET_ORIGIN_ENV} ignored: it came from the state directory's .env; set it in the process's own environment (the container or service unit), or gateway.controlUi.assetOrigin`,
    );
  }
  const setting = resolveUiAssetOriginSetting({ env, configValue: params.configValue });
  if (setting.kind === "unset") {
    return params.root;
  }
  if (setting.kind === "invalid") {
    const name = setting.source === "env" ? UI_ASSET_ORIGIN_ENV : "gateway.controlUi.assetOrigin";
    log.warn(
      { evt: UI_ASSET_ORIGIN_EVENTS.invalid, source: setting.source },
      `${name} ignored: ${setting.reason}; it must be an https origin alone, such as https://assets.example.com`,
    );
    return params.root;
  }
  if (params.root?.kind !== "resolved") {
    return params.root;
  }
  const rootPath = params.root.path;
  const monitor = createUiAssetOriginMonitor({
    origin: setting.origin,
    readEntry: () => {
      const entry = findIndexHtmlEntryScript(fs.readFileSync(path.join(rootPath, "index.html"), "utf8"));
      const integrity = entry ? assetIntegrity(rootPath, entry) : null;
      return entry && integrity ? { path: entry, integrity } : null;
    },
    fetchImpl: params.fetchImpl,
    log,
  });
  params.bootJobs.start("ui-asset-origin-check", (signal) => monitor.run(signal));
  return { ...params.root, assetOrigin: monitor };
}
