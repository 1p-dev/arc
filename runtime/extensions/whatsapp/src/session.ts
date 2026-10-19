import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  makeWASocket,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import { formatCliCommand } from "player-one/plugin-sdk/cli-runtime";
import { VERSION } from "player-one/plugin-sdk/cli-runtime";
import { danger, shouldLogVerbose, success } from "player-one/plugin-sdk/runtime-env";
import { getChildLogger, toPinoLikeLogger } from "player-one/plugin-sdk/runtime-env";
import { ensureDir, resolveUserPath, TimeoutError, withTimeout } from "player-one/plugin-sdk/text-runtime";
import qrcode from "qrcode-terminal";
import {
  maybeRestoreCredsFromBackup,
  readCredsJsonRaw,
  resolveDefaultWebAuthDir,
  resolveWebCredsBackupPath,
  resolveWebCredsPath,
} from "./auth-store.js";
import { formatError, getStatusCode } from "./session-errors.js";
export { formatError, getStatusCode } from "./session-errors.js";

export {
  getWebAuthAgeMs,
  logoutWeb,
  logWebSelfId,
  pickWebChannel,
  readWebSelfId,
  WA_WEB_AUTH_DIR,
  webAuthExists,
} from "./auth-store.js";

const LOGGED_OUT_STATUS = DisconnectReason?.loggedOut ?? 401;

// Per-authDir queues so multi-account creds saves don't block each other.
const credsSaveQueues = new Map<string, Promise<void>>();
const CREDS_SAVE_FLUSH_TIMEOUT_MS = 15_000;
function enqueueSaveCreds(
  authDir: string,
  saveCreds: () => Promise<void> | void,
  logger: ReturnType<typeof getChildLogger>,
): void {
  const prev = credsSaveQueues.get(authDir) ?? Promise.resolve();
  const next = prev
    .then(() => safeSaveCreds(authDir, saveCreds, logger))
    .catch((err) => {
      logger.warn({ error: String(err) }, "WhatsApp creds save queue error");
    })
    .finally(() => {
      if (credsSaveQueues.get(authDir) === next) credsSaveQueues.delete(authDir);
    });
  credsSaveQueues.set(authDir, next);
}

async function safeSaveCreds(
  authDir: string,
  saveCreds: () => Promise<void> | void,
  logger: ReturnType<typeof getChildLogger>,
): Promise<void> {
  try {
    // Best-effort backup so we can recover after abrupt restarts.
    // Important: don't clobber a good backup with a corrupted/truncated creds.json.
    const credsPath = resolveWebCredsPath(authDir);
    const backupPath = resolveWebCredsBackupPath(authDir);
    const raw = readCredsJsonRaw(credsPath);
    if (raw) {
      try {
        JSON.parse(raw);
        fsSync.copyFileSync(credsPath, backupPath);
        try {
          fsSync.chmodSync(backupPath, 0o600);
        } catch {
          // best-effort on platforms that support it
        }
      } catch {
        // keep existing backup
      }
    }
  } catch {
    // ignore backup failures
  }
  try {
    await Promise.resolve(saveCreds());
    try {
      fsSync.chmodSync(resolveWebCredsPath(authDir), 0o600);
    } catch {
      // best-effort on platforms that support it
    }
  } catch (err) {
    logger.warn({ error: String(err) }, "failed saving WhatsApp creds");
  }
}

/**
 * Create a Baileys socket backed by the multi-file auth store we keep on disk.
 * Consumers can opt into QR printing for interactive login flows.
 */
export async function createWaSocket(
  printQr: boolean,
  verbose: boolean,
  opts: { authDir?: string; onQr?: (qr: string) => void } = {},
): Promise<ReturnType<typeof makeWASocket>> {
  // Honour the global debug toggle (PLAYER_ONE_LOG_LEVEL=debug / --verbose) in
  // addition to the caller's flag, so the LOGIN and 515-restart sockets — which
  // callers always create with verbose=false — still emit Baileys' internal
  // records (including the full <stream:error> node) when debugging a link
  // failure. Without this only the live monitor socket honoured the toggle.
  const effectiveVerbose = verbose || shouldLogVerbose();
  // "debug", not "info": Baileys logs frame receipt, decryption and message
  // processing at debug level. Capping at info hides whether an inbound
  // message reached the socket at all, which is the first question in every
  // delivery investigation.
  const baileysLevel = effectiveVerbose ? "debug" : "silent";
  const baseLogger = getChildLogger(
    { module: "baileys" },
    {
      level: baileysLevel,
    },
  );
  const logger = toPinoLikeLogger(baseLogger, baileysLevel);
  const authDir = resolveUserPath(opts.authDir ?? resolveDefaultWebAuthDir());
  await ensureDir(authDir);
  const sessionLogger = getChildLogger({ module: "web-session" });
  maybeRestoreCredsFromBackup(authDir);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    version,
    logger,
    printQRInTerminal: false,
    // Device name shown in the user's WhatsApp -> Linked Devices list.
    browser: ["player-one", "cli", VERSION],
    syncFullHistory: false,
    markOnlineOnConnect: false,
    // Skip Baileys' post-pair init queries (contacts / chats / app-state
    // sync). On an account with history these make the phone sit on
    // "Linking..." until it times out, leaving a broken pairing -- and we
    // consume none of that data (no contacts.*/chats.*/messaging-history.set
    // subscribers; group metadata is fetched lazily per-JID). The companion
    // stays connected on keep-alives without them. This is INDEPENDENT of the
    // device-revocation bug: that was the passive login-node flag, fixed in
    // patches/@whiskeysockets__baileys@7.0.0-rc13.patch (generateLoginNode
    // passive: false). Both are needed -- the patch stops the 401 revocation,
    // this stops the sync hang. Do not re-enable to "keep the socket active".
    fireInitQueries: false,
  });

  sock.ev.on("creds.update", () => enqueueSaveCreds(authDir, saveCreds, sessionLogger));
  sock.ev.on("connection.update", (update: Partial<import("@whiskeysockets/baileys").ConnectionState>) => {
    try {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        opts.onQr?.(qr);
        if (printQr) {
          console.log("Scan this QR in WhatsApp (Linked Devices):");
          qrcode.generate(qr, { small: true });
        }
      }
      if (connection === "close") {
        const status = getStatusCode(lastDisconnect?.error);
        if (status === LOGGED_OUT_STATUS) {
          console.error(danger(`WhatsApp session logged out. Run: ${formatCliCommand("1p channels login")}`));
        }
      }
      if (connection === "open" && verbose) {
        console.log(success("WhatsApp Web connected."));
      }
    } catch (err) {
      sessionLogger.error({ error: String(err) }, "connection.update handler error");
    }
  });

  // Handle WebSocket-level errors to prevent unhandled exceptions from crashing the process
  if (sock.ws && typeof (sock.ws as unknown as { on?: unknown }).on === "function") {
    sock.ws.on("error", (err: Error) => {
      sessionLogger.error({ error: String(err) }, "WebSocket error");
    });
  }

  return sock;
}

export async function waitForWaConnection(sock: ReturnType<typeof makeWASocket>) {
  return new Promise<void>((resolve, reject) => {
    type OffCapable = {
      off?: (event: string, listener: (...args: unknown[]) => void) => void;
    };
    const evWithOff = sock.ev as unknown as OffCapable;

    const handler = (...args: unknown[]) => {
      const update = (args[0] ?? {}) as Partial<import("@whiskeysockets/baileys").ConnectionState>;
      if (update.connection === "open") {
        evWithOff.off?.("connection.update", handler);
        resolve();
      }
      if (update.connection === "close") {
        evWithOff.off?.("connection.update", handler);
        reject(update.lastDisconnect ?? new Error("Connection closed"));
      }
    };

    sock.ev.on("connection.update", handler);
  });
}

/** Await pending credential saves — scoped to one authDir, or all if omitted. */
export function waitForCredsSaveQueue(authDir?: string): Promise<void> {
  if (authDir) {
    return credsSaveQueues.get(authDir) ?? Promise.resolve();
  }
  return Promise.all(credsSaveQueues.values()).then(() => {});
}

/** Await pending credential saves, but don't hang forever on stalled I/O. */
export async function waitForCredsSaveQueueWithTimeout(
  authDir: string,
  timeoutMs = CREDS_SAVE_FLUSH_TIMEOUT_MS,
): Promise<void> {
  try {
    // Stop waiting only, never abort: the queue is a credential write, and the
    // signal withTimeout hands the work is deliberately not passed to it.
    await withTimeout(() => waitForCredsSaveQueue(authDir), { timeoutMs, label: "WhatsApp credential save flush" });
  } catch (error) {
    // A stalled flush resolves quietly, as before; a failed one still throws.
    if (!TimeoutError.is(error)) {
      throw error;
    }
  }
}

export function newConnectionId() {
  return randomUUID();
}
