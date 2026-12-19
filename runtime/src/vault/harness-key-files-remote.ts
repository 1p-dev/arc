import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { HarnessKeyRef } from "./harness-key-refs.js";
import type { getVaultService } from "./runtime.js";
import { VaultAccessDeniedError } from "./service.js";
import type { VaultAuthorizationContext } from "./types.js";

/**
 * The key files of a harness session that runs on a paired computer, through
 * its Sidekick stream (harness agents plan, decision 14; lane E's `putKey` and
 * `removeKey` on the stream's handle). The computer writes each key owner-only
 * in the stream's own folder and removes them when the stream ends or the
 * connection drops, and sweeps the folder after a crash, so the gateway's
 * `vault-material-sweep` has nothing to do there.
 *
 * The client that opens a session's stream registers it as the session's sink
 * (`registerHarnessKeyFileSink`) and lets it go when the stream ends; while it
 * is registered, `ensureHarnessKeyFiles` writes the session's keys here instead
 * of with this machine's launcher. Unlike a file here, the gateway holds the
 * value for the moment it takes to hand it over (`resolveForRemoteHarnessKeyFile`),
 * since the computer has no launcher of the Vault's; it zeroes it straight after.
 *
 * A withdrawn grant removes the file at the next turn, or at the next minute's
 * check while the session sits idle (`revalidateRemoteHarnessKeyFiles`). A key
 * gone with a dropped connection is written again at the next turn, and the
 * harness's skill tells it to ask again when it finds one gone.
 */

const log = createSubsystemLogger("vault");

/** The stream's key verbs, as lane E's `NodeProcessStream` has them, plus optional pre-spawn batch open. */
export type HarnessKeyFileSink = {
  putKey: (name: string, data: Uint8Array) => Promise<string>;
  removeKey: (name: string) => Promise<boolean>;
  /**
   * Opens the session's stream with all initial keys staged before spawn (when the computer advertises
   * `sidekick.process:open-keys` and the session uses its own process). Returns `{ [env]: path }` when staged at
   * open, or `null` to fall back to per-key `putKey` on an older Sidekick, a shared adapter, or an already-open stream.
   */
  openWithKeys?: (keys: readonly { env: string; data: Uint8Array }[]) => Promise<Record<string, string> | null>;
  /** Whether the sink's paired computer currently advertises `sidekick.process:open-keys`. */
  supportsOpenKeys?: () => boolean;
};

type RemoteFile = { itemId: string; env: string; path: string };
type RemoteSession = { sink: HarnessKeyFileSink; recipient: string; files: Map<string, RemoteFile> };

const sessions = resolveGlobalSingleton(Symbol.for("player-one.vault.harnessKeyFileSinks"), () => ({
  bySession: new Map<string, RemoteSession>(),
})).bySession;

const slotOf = (sessionKey: string): string => sessionKey.trim().toLowerCase();

/**
 * The session's harness runs on a paired computer through `sink` from now on;
 * the returned function lets it go (the stream ended: the computer has removed
 * its keys). Registering again replaces the sink, and its files with it.
 */
export function registerHarnessKeyFileSink(params: {
  sessionKey: string;
  recipient: string;
  sink: HarnessKeyFileSink;
}): () => void {
  const slot = slotOf(params.sessionKey);
  const session: RemoteSession = { sink: params.sink, recipient: params.recipient, files: new Map() };
  sessions.set(slot, session);
  return () => {
    if (sessions.get(slot) === session) {
      sessions.delete(slot);
    }
  };
}

export function hasHarnessKeyFileSink(sessionKey: string): boolean {
  return sessions.has(slotOf(sessionKey));
}

export function remoteHarnessKeyFileSinkSupportsOpenKeys(sessionKey: string): boolean {
  return sessions.get(slotOf(sessionKey))?.sink.supportsOpenKeys?.() === true;
}

export function anyRemoteHarnessKeyFile(): boolean {
  return [...sessions.values()].some((session) => session.files.size > 0);
}

type VaultServiceLike = Awaited<ReturnType<typeof getVaultService>>;

export type RemoteKeyFileResult = { environment: Record<string, string>; withoutFile: HarnessKeyRef[] };

/**
 * The session's keys as files on its computer for the turn about to start:
 * written for each key still granted that has none, removed for one whose
 * grant is gone. A key the computer will not take fails the turn, as a
 * launcher that cannot write one does here.
 */
export async function ensureRemoteHarnessKeyFiles(params: {
  sessionKey: string;
  keys: readonly HarnessKeyRef[];
  context: VaultAuthorizationContext;
  service: VaultServiceLike;
}): Promise<RemoteKeyFileResult> {
  const session = sessions.get(slotOf(params.sessionKey));
  if (!session) {
    throw new Error("this session has no stream to write its key files to");
  }
  const withoutFile: HarnessKeyRef[] = [];
  const missing: HarnessKeyRef[] = [];
  for (const key of params.keys) {
    const live = session.files.get(key.env);
    if (!(await params.service.harnessHoldsUse(params.context, key.itemId))) {
      if (live) {
        await removeRemoteFile(params.sessionKey, session, live, "withdrawn");
      }
      withoutFile.push(key);
      continue;
    }
    if (!live) {
      missing.push(key);
    }
  }
  if (missing.length > 0 && session.files.size === 0 && session.sink.openWithKeys) {
    const entries: Array<{ key: HarnessKeyRef; data: Buffer }> = [];
    try {
      for (const key of missing) {
        try {
          const data = await params.service.resolveForRemoteHarnessKeyFile(params.context, key.itemId);
          entries.push({ key, data });
        } catch (error) {
          if (error instanceof VaultAccessDeniedError) {
            withoutFile.push(key);
            continue;
          }
          throw error;
        }
      }
      if (entries.length > 0) {
        const paths = await session.sink.openWithKeys(entries.map(({ key, data }) => ({ env: key.env, data })));
        if (paths !== null) {
          for (const entry of entries) {
            const filePath = paths[entry.key.env];
            if (typeof filePath !== "string" || filePath.length === 0) {
              throw new Error(`the computer answered no path for ${entry.key.env}`);
            }
          }
          for (const entry of entries) {
            session.files.set(entry.key.env, {
              itemId: entry.key.itemId,
              env: entry.key.env,
              path: paths[entry.key.env],
            });
            log.info(`evt=harness_key_file_remote_written session=${params.sessionKey} item=${entry.key.itemId}`);
          }
        } else {
          for (const entry of entries) {
            const path = await session.sink.putKey(entry.key.env, entry.data);
            session.files.set(entry.key.env, { itemId: entry.key.itemId, env: entry.key.env, path });
            log.info(`evt=harness_key_file_remote_written session=${params.sessionKey} item=${entry.key.itemId}`);
          }
        }
      }
    } finally {
      for (const entry of entries) {
        entry.data.fill(0);
      }
    }
  } else {
    for (const key of missing) {
      let material: Buffer;
      try {
        material = await params.service.resolveForRemoteHarnessKeyFile(params.context, key.itemId);
      } catch (error) {
        if (error instanceof VaultAccessDeniedError) {
          withoutFile.push(key);
          continue;
        }
        throw error;
      }
      try {
        const path = await session.sink.putKey(key.env, material);
        session.files.set(key.env, { itemId: key.itemId, env: key.env, path });
        log.info(`evt=harness_key_file_remote_written session=${params.sessionKey} item=${key.itemId}`);
      } finally {
        material.fill(0);
      }
    }
  }
  const environment = Object.fromEntries([...session.files.values()].map((file) => [file.env, file.path]));
  return { environment, withoutFile };
}

async function removeRemoteFile(
  sessionKey: string,
  session: RemoteSession,
  file: RemoteFile,
  why: string,
): Promise<void> {
  session.files.delete(file.env);
  try {
    await session.sink.removeKey(file.env);
  } catch (error) {
    // The stream may already be gone, and its keys with it; the companion's sweep takes what is left.
    log.warn(
      `evt=harness_key_file_remote_remove_failed session=${sessionKey} item=${file.itemId} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return;
  }
  log.info(`evt=harness_key_file_removed session=${sessionKey} item=${file.itemId} why=${why} remote=1`);
}

/** Removes every key file of the session from its computer: it closed, stopped or was halted. */
export async function releaseRemoteHarnessKeyFiles(sessionKey: string, why: string): Promise<void> {
  const session = sessions.get(slotOf(sessionKey));
  if (!session) {
    return;
  }
  await Promise.all([...session.files.values()].map((file) => removeRemoteFile(sessionKey, session, file, why)));
}

/** Checks every remote file again, as the minute's check does here: a key whose grant is gone is removed. */
export async function revalidateRemoteHarnessKeyFiles(
  service: VaultServiceLike,
  contextOf: (sessionKey: string, recipient: string) => VaultAuthorizationContext,
): Promise<void> {
  for (const [slot, session] of sessions) {
    for (const file of session.files.values()) {
      let granted: boolean;
      try {
        granted = await service.harnessHoldsUse(contextOf(slot, session.recipient), file.itemId);
      } catch {
        // Kept for now: the check failed, it did not say no; the next one decides.
        continue;
      }
      if (!granted) {
        await removeRemoteFile(slot, session, file, "withdrawn");
      }
    }
  }
}

export function resetHarnessKeyFileSinksForTests(): void {
  sessions.clear();
}
