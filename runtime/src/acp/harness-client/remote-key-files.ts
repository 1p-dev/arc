/**
 * A harness session's key files on the paired computer it runs on (plan `harness-agents`, decision 14; lane D's
 * `registerHarnessKeyFileSink`, lane E's stream `putKey` and `removeKey`).
 *
 * The sink is registered when the session is ensured, before anything opens, so the Vault never writes a key of a
 * session on a computer as a file on this installation. It forwards to the stream the session's adapter runs on,
 * opening the session first when it has none yet, and keeps each key's path there, which is the environment the
 * session's next start or resume names (`session-facts.ts`): the Vault's own registry holds only this installation's
 * files.
 *
 * Names on the computer are lowercase, as a stream takes them, and carry the session's tag, since a shared adapter's
 * stream holds every one of its sessions' keys in one folder: two sessions' `P1_KEY_FILE_GH` must not be one file.
 * Every harness of that account can read them all, as on this installation (plan "Known limits").
 */

import { createHash } from "node:crypto";
import { registerRemoteRunNoticeSink } from "../../run-notice/remote-url-file.js";
import { registerHarnessKeyFileSink } from "../../vault/harness-key-files-remote.js";
import type { AcpChannelKeyFiles, AcpLaunchKey } from "./transport.js";

const HARNESS_KEY_ENV_PATTERN = /^P1_KEY_FILE_[A-Z0-9_]+$/u;
const MAX_REMOTE_KEY_NAME_CHARS = 64;
const TRUNCATED_KEY_HASH_CHARS = 8;

/**
 * At most 64 characters, as a stream's key name is. Long env names that would otherwise truncate to the same 64-char
 * prefix keep a deterministic 8-hex SHA-256 suffix of the full env name so two distinct keys (or `_2` dedupe suffixes)
 * never collide in `process.stream.open` or overwrite each other in `key.put`.
 */
function remoteKeyName(tag: string, env: string): string {
  const prefix = tag.slice(0, 12);
  const body = env.toLowerCase().replace(/[^a-z0-9_-]/gu, "_");
  const plain = `${prefix}.${body}`;
  if (plain.length <= MAX_REMOTE_KEY_NAME_CHARS) {
    return plain;
  }
  const hash = createHash("sha256").update(env).digest("hex").slice(0, TRUNCATED_KEY_HASH_CHARS);
  const maxBody = MAX_REMOTE_KEY_NAME_CHARS - prefix.length - 1 - 1 - hash.length;
  return `${prefix}.${body.slice(0, maxBody)}_${hash}`;
}

export type RemoteKeyFileSink = {
  /** The variable each key file is named by, and its path on the computer. */
  environment(): Record<string, string>;
  /** Whether the current stream received its key files in its launch environment via `sidekick.process:open-keys`. */
  deliveredInEnv(): boolean;
  /** Whether a `putKey` or `openWithKeys` write is currently in flight through this sink. */
  writing(): boolean;
  /** The stream to write through now: the session's adapter's (`null` once it has gone). */
  use(keyFiles: AcpChannelKeyFiles | null): void;
  /**
   * The stream this session's key files lived on has ended (reclaim, idle release, adapter crash, or stop of an
   * own-process adapter), so its files are gone on the computer: forget them and re-register with the Vault so the
   * next turn writes them anew before the turn opens.
   */
  invalidate(): void;
  /** Lets the sink go: the session closed. */
  release(): void;
};

/**
 * Registers the session's sink. `open` opens the session when a key is written before it has (the manager writes a
 * turn's keys before the turn opens it), and answers the stream it opened on.
 */
export function registerRemoteKeyFileSink(params: {
  sessionKey: string;
  recipient: string;
  tag: string;
  open: () => Promise<AcpChannelKeyFiles | null>;
  openWithKeys?: (keys: readonly AcpLaunchKey[]) => Promise<{ openKeyPaths?: Readonly<Record<string, string>> } | null>;
  supportsOpenKeys?: () => boolean;
}): RemoteKeyFileSink {
  let current: AcpChannelKeyFiles | null = null;
  /** The last stream it wrote through, so a stream that replaced it, after a gap or not, is told apart. */
  let last: AcpChannelKeyFiles | null = null;
  let released = false;
  let writesInFlight = 0;
  let openedWithKeyEnv = false;
  const paths = new Map<string, string>();
  /** Ephemeral run-notice URL files on the current stream: tracked separately from Vault `P1_KEY_FILE_*` env vars. */
  const noticeNames = new Set<string>();
  const channel = async (): Promise<AcpChannelKeyFiles> => {
    const keyFiles = current ?? (await params.open());
    if (!keyFiles) {
      throw new Error("the computer this session runs on takes no key files");
    }
    return keyFiles;
  };
  const sink = {
    putKey: async (name: string, data: Uint8Array): Promise<string> => {
      writesInFlight += 1;
      try {
        const path = await (await channel()).putKey(remoteKeyName(params.tag, name), data);
        paths.set(name, path);
        openedWithKeyEnv = false;
        return path;
      } finally {
        writesInFlight = Math.max(0, writesInFlight - 1);
      }
    },
    ...(params.openWithKeys
      ? {
          openWithKeys: async (
            keys: readonly { env: string; data: Uint8Array }[],
          ): Promise<Record<string, string> | null> => {
            if (current !== null || keys.length === 0 || params.supportsOpenKeys?.() === false) {
              return null;
            }
            const named: AcpLaunchKey[] = keys.map((key) => {
              if (!HARNESS_KEY_ENV_PATTERN.test(key.env)) {
                throw new Error("harness key file variable must match P1_KEY_FILE_<NAME>");
              }
              return { name: remoteKeyName(params.tag, key.env), env: key.env, data: key.data };
            });
            writesInFlight += 1;
            try {
              const opened = await params.openWithKeys!(named);
              if (!opened) {
                return null;
              }
              const byEnv: Record<string, string> = {};
              for (const item of named) {
                const filePath = opened.openKeyPaths?.[item.name];
                if (typeof filePath !== "string" || filePath.length === 0) {
                  throw new Error(`the computer answered no path for ${item.env}`);
                }
                byEnv[item.env] = filePath;
              }
              for (const [env, filePath] of Object.entries(byEnv)) {
                paths.set(env, filePath);
              }
              openedWithKeyEnv = true;
              return byEnv;
            } finally {
              writesInFlight = Math.max(0, writesInFlight - 1);
            }
          },
        }
      : {}),
    ...(params.supportsOpenKeys ? { supportsOpenKeys: params.supportsOpenKeys } : {}),
    // Through the stream the key was written to, even after the session left it: on a shared adapter that stream
    // lives on for its other sessions, and a key left there outlived a stop, a close and a withdrawn grant (security
    // review of `arc/ha-int` 60122f12a3, M7). A stream that has ended took its keys with it.
    removeKey: async (name: string): Promise<boolean> => {
      paths.delete(name);
      const target = current ?? last;
      return target ? await target.removeKey(remoteKeyName(params.tag, name)) : false;
    },
  };
  const noticeSink = {
    putFile: async (name: string, data: Uint8Array): Promise<string> => {
      writesInFlight += 1;
      try {
        const remoteName = remoteKeyName(params.tag, name);
        const filePath = await (await channel()).putKey(remoteName, data);
        noticeNames.add(remoteName);
        return filePath;
      } finally {
        writesInFlight = Math.max(0, writesInFlight - 1);
      }
    },
    removeFile: async (name: string): Promise<boolean> => {
      const remoteName = remoteKeyName(params.tag, name);
      noticeNames.delete(remoteName);
      const target = current ?? last;
      return target ? await target.removeKey(remoteName) : false;
    },
  };
  let unregister = registerHarnessKeyFileSink({ sessionKey: params.sessionKey, recipient: params.recipient, sink });
  let unregisterNotice = registerRemoteRunNoticeSink(params.sessionKey, noticeSink);
  const clearNoticeFilesFrom = (target: AcpChannelKeyFiles | null) => {
    if (target) {
      for (const remoteName of noticeNames) {
        void target.removeKey(remoteName).catch(() => false);
      }
    }
    noticeNames.clear();
  };
  const resetForNewStream = () => {
    paths.clear();
    openedWithKeyEnv = false;
    unregister();
    unregisterNotice();
    if (!released) {
      unregister = registerHarnessKeyFileSink({ sessionKey: params.sessionKey, recipient: params.recipient, sink });
      unregisterNotice = registerRemoteRunNoticeSink(params.sessionKey, noticeSink);
    }
  };
  return {
    environment: () => Object.fromEntries(paths),
    deliveredInEnv: () => openedWithKeyEnv,
    writing: () => writesInFlight > 0,
    use: (keyFiles) => {
      if (keyFiles && last && keyFiles !== last) {
        // A new stream holds none of the old one's files: they leave the old one first (it may live on for other
        // sessions), and registering again tells the Vault, which writes them anew on the new one.
        const old = last;
        for (const name of paths.keys()) {
          void old.removeKey(remoteKeyName(params.tag, name)).catch(() => false);
        }
        clearNoticeFilesFrom(old);
        resetForNewStream();
      }
      current = keyFiles;
      last = keyFiles ?? last;
    },
    invalidate: () => {
      if (released) {
        return;
      }
      if (last) {
        // Best-effort cleanup in case the replaced stream's stop failed and it survived on the computer.
        const old = last;
        for (const name of paths.keys()) {
          void old.removeKey(remoteKeyName(params.tag, name)).catch(() => false);
        }
        clearNoticeFilesFrom(old);
      } else {
        noticeNames.clear();
      }
      current = null;
      last = null;
      resetForNewStream();
    },
    release: () => {
      released = true;
      clearNoticeFilesFrom(current ?? last);
      paths.clear();
      openedWithKeyEnv = false;
      current = null;
      last = null;
      unregister();
      unregisterNotice();
    },
  };
}
