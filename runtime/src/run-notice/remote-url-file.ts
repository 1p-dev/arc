/**
 * Remote run-notice URL files for coding harnesses running on a paired computer.
 *
 * A harness running through Sidekick cannot read files in the gateway's state
 * dir. When its session registers a remote sink (`acp/harness-client/remote-key-files.ts`,
 * backed by Sidekick's `process.stream.key.put` / `remove`), `run_notice` writes
 * the URL directly into that stream's private 0700 key folder on the paired
 * computer (mode 0600, owner-only, never a symlink) and returns that computer's
 * path. Spending, revoking, cancelling or expiring the notice removes the file
 * so it frees its slot against Sidekick's per-stream key cap; Sidekick also
 * deletes the whole folder when the stream ends or the connection drops.
 *
 * Kept as a tiny leaf module so `infra/webhook-endpoints.ts` and
 * `run-notice/url-file.ts` can trigger remote cleanup without importing Vault
 * or ACP modules into the low-level runtime graph.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const log = createSubsystemLogger("run-notice");

/** Endpoint ids are `whk_` and alphanumeric/underscore (`infra/webhook-endpoints.ts`); anything else never becomes a file name. */
export const RUN_NOTICE_ENDPOINT_ID_RE = /^whk_[A-Za-z0-9_]{1,64}$/;

const NOTICE_URL_RE = /^https?:\/\/[^\s]+$/;

export type RemoteRunNoticeSink = {
  putFile: (name: string, data: Uint8Array) => Promise<string>;
  removeFile: (name: string) => Promise<boolean>;
};

type TrackedRemoteFile = {
  sink: RemoteRunNoticeSink;
  keyName: string;
};

type RemoteRunNoticeRegistry = {
  sinksBySession: Map<string, RemoteRunNoticeSink>;
  filesByEndpoint: Map<string, TrackedRemoteFile>;
};

const registry = resolveGlobalSingleton(
  Symbol.for("player-one.runNotice.remoteSinks"),
  (): RemoteRunNoticeRegistry => ({
    sinksBySession: new Map(),
    filesByEndpoint: new Map(),
  }),
);

const slotOf = (sessionKey: string): string => sessionKey.trim().toLowerCase();

/** Lowercase Sidekick key-file name for one run-notice endpoint (fits Sidekick's 64-char limit with session tag). */
export function remoteRunNoticeKeyName(id: string): string {
  if (!RUN_NOTICE_ENDPOINT_ID_RE.test(id)) {
    throw new Error("run-notice: not an endpoint id");
  }
  return `rn_${id.toLowerCase()}.url`;
}

/** The non-secret reference handle `run_notice` returns beside `id` and `path`. */
export function formatRunNoticeRef(id: string): string {
  if (!RUN_NOTICE_ENDPOINT_ID_RE.test(id)) {
    throw new Error("run-notice: not an endpoint id");
  }
  return `run_notice:{${id}}`;
}

/**
 * Registers the remote file sink for a paired-computer harness session.
 * The returned disposer unregisters the sink and drops any endpoint entries
 * that pointed to it (the sink itself cleans up its stream's files).
 */
export function registerRemoteRunNoticeSink(sessionKey: string, sink: RemoteRunNoticeSink): () => void {
  const slot = slotOf(sessionKey);
  registry.sinksBySession.set(slot, sink);
  return () => {
    if (registry.sinksBySession.get(slot) === sink) {
      registry.sinksBySession.delete(slot);
    }
    for (const [id, entry] of registry.filesByEndpoint) {
      if (entry.sink === sink) {
        registry.filesByEndpoint.delete(id);
      }
    }
  };
}

export function hasRemoteRunNoticeSink(sessionKey: string): boolean {
  return registry.sinksBySession.has(slotOf(sessionKey));
}

/**
 * Writes the notice URL as an owner-only file on the session's paired computer
 * and returns its path there. Zeroes the encoded URL buffer immediately after
 * the wire send, whether the write succeeded or failed.
 */
export async function writeRemoteRunNoticeUrlFile(sessionKey: string, id: string, url: string): Promise<string> {
  if (!RUN_NOTICE_ENDPOINT_ID_RE.test(id)) {
    throw new Error("run-notice: not an endpoint id");
  }
  if (!NOTICE_URL_RE.test(url)) {
    throw new Error("run-notice: not a notice URL");
  }
  const sink = registry.sinksBySession.get(slotOf(sessionKey));
  if (!sink) {
    throw new Error("run-notice: this session has no paired computer stream to write its notice file to");
  }
  const keyName = remoteRunNoticeKeyName(id);
  const bytes = Buffer.from(`${url}\n`, "utf8");
  let filePath: string;
  try {
    filePath = await sink.putFile(keyName, bytes);
  } finally {
    bytes.fill(0);
  }
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\u0000") ||
    /[\r\n]/u.test(filePath)
  ) {
    // Best effort: do not leave a written key behind if the companion answered a malformed path.
    void sink.removeFile(keyName).catch(() => false);
    throw new Error("run-notice: the paired computer answered an invalid path for the notice file");
  }
  registry.filesByEndpoint.set(id, { sink, keyName });
  return filePath;
}

/** Removes a tracked remote notice file from its paired computer. Never throws. */
export async function removeRemoteRunNoticeUrlFile(id: string): Promise<boolean> {
  if (!RUN_NOTICE_ENDPOINT_ID_RE.test(id)) {
    return false;
  }
  const entry = registry.filesByEndpoint.get(id);
  if (!entry) {
    return false;
  }
  registry.filesByEndpoint.delete(id);
  try {
    return await entry.sink.removeFile(entry.keyName);
  } catch (error) {
    log.warn(
      `evt=run-notice-remote-file-remove-failed endpoint=${id} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return false;
  }
}

/** Synchronous best-effort trigger for `removeRunNoticeUrlFile`: returns true when a remote file was tracked. */
export function removeRemoteRunNoticeUrlFileBestEffort(id: string): boolean {
  if (!RUN_NOTICE_ENDPOINT_ID_RE.test(id) || !registry.filesByEndpoint.has(id)) {
    return false;
  }
  void removeRemoteRunNoticeUrlFile(id);
  return true;
}

/**
 * Triggers best-effort removal of any tracked remote notice file whose endpoint
 * `isActive` says is no longer usable. Matches `sweepRunNoticeUrlFiles` semantics:
 * keeps an entry when `isActive` throws.
 */
export function sweepRemoteRunNoticeUrlFiles(isActive: (id: string) => boolean): number {
  let removed = 0;
  for (const id of Array.from(registry.filesByEndpoint.keys())) {
    let keep: boolean;
    try {
      keep = isActive(id);
    } catch {
      keep = true;
    }
    if (!keep && removeRemoteRunNoticeUrlFileBestEffort(id)) {
      removed += 1;
    }
  }
  return removed;
}

export function resetRemoteRunNoticeSinksForTests(): void {
  registry.sinksBySession.clear();
  registry.filesByEndpoint.clear();
}
