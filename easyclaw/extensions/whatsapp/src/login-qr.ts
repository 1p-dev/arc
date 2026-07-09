import { randomUUID } from "node:crypto";
import { DisconnectReason } from "@whiskeysockets/baileys";
import { loadConfig } from "openclaw/plugin-sdk/config-runtime";
import { danger, info, success } from "openclaw/plugin-sdk/runtime-env";
import { defaultRuntime, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { logInfo } from "openclaw/plugin-sdk/text-runtime";
import { resolveWhatsAppAccount } from "./accounts.js";
import { renderQrPngBase64 } from "./qr-image.js";
import {
  createWaSocket,
  formatError,
  getStatusCode,
  logoutWeb,
  readWebSelfId,
  waitForCredsSaveQueueWithTimeout,
  waitForWaConnection,
  webAuthExists,
} from "./session.js";

const LOGGED_OUT_STATUS = DisconnectReason?.loggedOut ?? 401;

type WaSocket = Awaited<ReturnType<typeof createWaSocket>>;

type ActiveLogin = {
  accountId: string;
  authDir: string;
  isLegacyAuthDir: boolean;
  id: string;
  sock: WaSocket;
  startedAt: number;
  qr?: string;
  qrDataUrl?: string;
  connected: boolean;
  error?: string;
  errorStatus?: number;
  waitPromise: Promise<void>;
  restartAttempted: boolean;
  wentLive: boolean;
  verbose: boolean;
};

const ACTIVE_LOGIN_TTL_MS = 3 * 60_000;
const activeLogins = new Map<string, ActiveLogin>();

function closeSocket(sock: WaSocket) {
  try {
    sock.ws?.close();
  } catch {
    // ignore
  }
}

async function resetActiveLogin(accountId: string, reason?: string) {
  const login = activeLogins.get(accountId);
  if (login) {
    closeSocket(login.sock);
    activeLogins.delete(accountId);
  }
  if (reason) {
    logInfo(reason);
  }
}

function isLoginFresh(login: ActiveLogin) {
  return Date.now() - login.startedAt < ACTIVE_LOGIN_TTL_MS;
}

/**
 * Bring the WhatsApp inbound monitor online immediately after a successful
 * link, so the channel starts listening without a gateway restart. Flushes the
 * credential save queue first so the monitor reads a complete auth store, then
 * asks the gateway's channel manager to start this account via the in-process
 * bridge published in server.impl.ts (`__g1_startChannelAccount`). Best-effort:
 * if the bridge is absent (e.g. a CLI login with no running gateway) or the
 * start fails, the channel still comes up on the next gateway restart or
 * health-monitor pass, so we only log and move on.
 */
async function startChannelAfterLogin(authDir: string, accountId: string, runtime: RuntimeEnv) {
  try {
    await waitForCredsSaveQueueWithTimeout(authDir);
  } catch {
    // best-effort flush; start anyway -- the monitor re-reads creds on connect
  }
  const startAccount = (
    globalThis as {
      __g1_startChannelAccount?: (channel: string, accountId?: string) => Promise<void>;
    }
  ).__g1_startChannelAccount;
  if (!startAccount) {
    return;
  }
  try {
    await startAccount("whatsapp", accountId);
  } catch (err) {
    runtime.log(
      danger(
        `WhatsApp linked but the channel did not auto-start (${formatError(err)}); ` +
          "restart the gateway to begin listening.",
      ),
    );
  }
}

/**
 * Bring the live inbound monitor online once the login socket has authenticated.
 * The monitor owns the persistent socket, so close the login socket first and
 * never run two sockets on one authDir. Guarded so the handoff happens once.
 */
async function goLiveAfterLogin(login: ActiveLogin, runtime: RuntimeEnv) {
  if (login.wentLive) {
    return;
  }
  login.wentLive = true;
  login.connected = true;
  // Close the login socket (the monitor owns the persistent one) but KEEP the
  // activeLogins entry so a later waitForWebLogin poll — which may only run after
  // this event-driven handoff already completed — still observes connected=true
  // and reports the link as successful. resetActiveLogin / the TTL prune it later.
  closeSocket(login.sock);
  try {
    await startChannelAfterLogin(login.authDir, login.accountId, runtime);
  } catch (err) {
    runtime.log(danger(`WhatsApp channel go-live after login failed: ${formatError(err)}`));
  }
}

function attachLoginWaiter(accountId: string, login: ActiveLogin, runtime: RuntimeEnv) {
  login.waitPromise = waitForWaConnection(login.sock)
    .then(async () => {
      const current = activeLogins.get(accountId);
      if (current?.id !== login.id) {
        return;
      }
      // Event-driven go-live: complete the link as soon as the socket opens,
      // without depending on a waitForWebLogin poll being active at that moment.
      await goLiveAfterLogin(current, runtime);
    })
    .catch(async (err) => {
      const current = activeLogins.get(accountId);
      if (current?.id !== login.id) {
        return;
      }
      const status = getStatusCode(err);
      // WhatsApp closes the socket right after pairing with a 515 "restart
      // required" and REQUIRES a reconnect using the saved creds. Handle it here
      // (event-driven) so the reconnect happens even when no waitForWebLogin poll
      // is active — the pairing can complete long after the wait call returned,
      // which previously left the link stuck half-paired until a manual gateway
      // restart.
      if (status === 515 && !current.restartAttempted) {
        const restarted = await restartLoginSocket(current, runtime);
        if (restarted) {
          return;
        }
      }
      current.error = formatError(err);
      current.errorStatus = status;
    });
}

async function restartLoginSocket(login: ActiveLogin, runtime: RuntimeEnv) {
  if (login.restartAttempted) {
    return false;
  }
  login.restartAttempted = true;
  runtime.log(
    info("WhatsApp asked for a restart after pairing (code 515); waiting for creds to save…"),
  );
  closeSocket(login.sock);
  await waitForCredsSaveQueueWithTimeout(login.authDir);
  try {
    const sock = await createWaSocket(false, login.verbose, {
      authDir: login.authDir,
    });
    login.sock = sock;
    login.connected = false;
    login.error = undefined;
    login.errorStatus = undefined;
    attachLoginWaiter(login.accountId, login, runtime);
    return true;
  } catch (err) {
    login.error = formatError(err);
    login.errorStatus = getStatusCode(err);
    return false;
  }
}

export async function startWebLoginWithQr(
  opts: {
    verbose?: boolean;
    timeoutMs?: number;
    force?: boolean;
    accountId?: string;
    runtime?: RuntimeEnv;
  } = {},
): Promise<{ qrDataUrl?: string; message: string }> {
  const runtime = opts.runtime ?? defaultRuntime;
  const cfg = loadConfig();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const hasWeb = await webAuthExists(account.authDir);
  const selfId = readWebSelfId(account.authDir);
  if (hasWeb && !opts.force) {
    const who = selfId.e164 ?? selfId.jid ?? "unknown";
    return {
      message: `WhatsApp is already linked (${who}). Say “relink” if you want a fresh QR.`,
    };
  }

  const existing = activeLogins.get(account.accountId);
  // Reuse an in-progress login only while its socket is still alive (no close or
  // error) and within the QR TTL, and re-render from the LATEST rotation Baileys
  // emitted rather than the first code we captured. WhatsApp rotates the QR every
  // ~20s; serving the stale first code after a slow caller comes back is exactly
  // what makes the phone reject the scan with "couldn't link device". A dead
  // socket (error set) falls through to a fresh login below.
  if (existing && isLoginFresh(existing) && existing.qr && !existing.error && !existing.wentLive) {
    const base64 = await renderQrPngBase64(existing.qr);
    existing.qrDataUrl = `data:image/png;base64,${base64}`;
    return {
      qrDataUrl: existing.qrDataUrl,
      message: "QR refreshed. Scan it in WhatsApp → Linked Devices.",
    };
  }

  await resetActiveLogin(account.accountId);

  let resolveQr: ((qr: string) => void) | null = null;
  let rejectQr: ((err: Error) => void) | null = null;
  const qrPromise = new Promise<string>((resolve, reject) => {
    resolveQr = resolve;
    rejectQr = reject;
  });

  const qrTimer = setTimeout(
    () => {
      rejectQr?.(new Error("Timed out waiting for WhatsApp QR"));
    },
    Math.max(opts.timeoutMs ?? 30_000, 5000),
  );

  let sock: WaSocket;
  let pendingQr: string | null = null;
  try {
    sock = await createWaSocket(false, Boolean(opts.verbose), {
      authDir: account.authDir,
      onQr: (qr: string) => {
        // Track every rotation so a later (cached) start serves the CURRENT code.
        // WhatsApp rotates the QR roughly every 20s; keeping only the first one
        // guarantees a dead scan once any delay passes before the user scans.
        const current = activeLogins.get(account.accountId);
        if (current) {
          current.qr = qr;
          current.qrDataUrl = undefined; // stale; re-rendered lazily from `qr`
        }
        if (pendingQr) {
          return;
        }
        pendingQr = qr;
        clearTimeout(qrTimer);
        runtime.log(info("WhatsApp QR received."));
        resolveQr?.(qr);
      },
    });
  } catch (err) {
    clearTimeout(qrTimer);
    await resetActiveLogin(account.accountId);
    return {
      message: `Failed to start WhatsApp login: ${String(err)}`,
    };
  }
  const login: ActiveLogin = {
    accountId: account.accountId,
    authDir: account.authDir,
    isLegacyAuthDir: account.isLegacyAuthDir,
    id: randomUUID(),
    sock,
    startedAt: Date.now(),
    connected: false,
    waitPromise: Promise.resolve(),
    restartAttempted: false,
    wentLive: false,
    verbose: Boolean(opts.verbose),
  };
  activeLogins.set(account.accountId, login);
  if (pendingQr && !login.qr) {
    login.qr = pendingQr;
  }
  attachLoginWaiter(account.accountId, login, runtime);

  let qr: string;
  try {
    qr = await qrPromise;
  } catch (err) {
    clearTimeout(qrTimer);
    await resetActiveLogin(account.accountId);
    return {
      message: `Failed to get QR: ${String(err)}`,
    };
  }

  const base64 = await renderQrPngBase64(qr);
  login.qrDataUrl = `data:image/png;base64,${base64}`;
  return {
    qrDataUrl: login.qrDataUrl,
    message: "Scan this QR in WhatsApp → Linked Devices.",
  };
}

export async function waitForWebLogin(
  opts: { timeoutMs?: number; runtime?: RuntimeEnv; accountId?: string } = {},
): Promise<{ connected: boolean; message: string }> {
  const runtime = opts.runtime ?? defaultRuntime;
  const cfg = loadConfig();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const activeLogin = activeLogins.get(account.accountId);
  // The event-driven waiter may have completed the link (goLiveAfterLogin) before
  // this poll ran. Report success from the retained login, or — if it was already
  // pruned — from the persisted web session on disk.
  if (activeLogin?.connected || activeLogin?.wentLive) {
    const message = "✅ Linked! WhatsApp is ready.";
    runtime.log(success(message));
    return { connected: true, message };
  }
  if (!activeLogin) {
    if (await webAuthExists(account.authDir)) {
      const message = "✅ Linked! WhatsApp is ready.";
      runtime.log(success(message));
      return { connected: true, message };
    }
    return {
      connected: false,
      message: "No active WhatsApp login in progress.",
    };
  }

  const login = activeLogin;
  if (!isLoginFresh(login)) {
    await resetActiveLogin(account.accountId);
    return {
      connected: false,
      message: "The login QR expired. Ask me to generate a new one.",
    };
  }
  const timeoutMs = Math.max(opts.timeoutMs ?? 120_000, 1000);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    // The waiter brings the monitor online event-driven (goLiveAfterLogin) and sets
    // connected=true on this captured object even if no poll was active — report it.
    if (login.connected) {
      const message = "✅ Linked! WhatsApp is ready.";
      runtime.log(success(message));
      return { connected: true, message };
    }
    // If this login was superseded (force-relink) or pruned, stop observing rather
    // than spinning to the deadline; fall back to the on-disk session for success.
    const current = activeLogins.get(account.accountId);
    if (!current || current.id !== login.id) {
      if (await webAuthExists(account.authDir)) {
        const message = "✅ Linked! WhatsApp is ready.";
        runtime.log(success(message));
        return { connected: true, message };
      }
      return {
        connected: false,
        message: "This QR login was replaced by a newer one.",
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        connected: false,
        message: "Still waiting for the QR scan. Let me know when you’ve scanned it.",
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), remaining);
    });
    const result = await Promise.race([login.waitPromise.then(() => "done"), timeout]);
    if (timer) {
      clearTimeout(timer);
    }

    if (result === "timeout") {
      return {
        connected: false,
        message: "Still waiting for the QR scan. Let me know when you’ve scanned it.",
      };
    }

    if (login.connected) {
      const message = "✅ Linked! WhatsApp is ready.";
      runtime.log(success(message));
      return { connected: true, message };
    }

    if (login.error) {
      if (login.errorStatus === LOGGED_OUT_STATUS) {
        await logoutWeb({
          authDir: login.authDir,
          isLegacyAuthDir: login.isLegacyAuthDir,
          runtime,
        });
        const message =
          "WhatsApp reported the session is logged out. Cleared cached web session; please scan a new QR.";
        await resetActiveLogin(account.accountId, message);
        runtime.log(danger(message));
        return { connected: false, message };
      }
      const message = `WhatsApp login failed: ${login.error}`;
      await resetActiveLogin(account.accountId, message);
      runtime.log(danger(message));
      return { connected: false, message };
    }

    // Neither open nor errored yet: the waiter is mid 515-restart and has
    // re-attached a fresh socket. Yield briefly (avoid a hot spin while the new
    // socket is being created) and keep observing until the deadline.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
