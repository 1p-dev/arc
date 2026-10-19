import { beforeEach, describe, expect, it, vi } from "vitest";
import { startWebLoginWithQr, waitForWebLogin } from "./login-qr.js";
import { renderQrPngBase64 } from "./qr-image.js";
import { createWaSocket, logoutWeb, waitForCredsSaveQueueWithTimeout, waitForWaConnection } from "./session.js";

vi.mock("./session.js", async () => {
  const actual = await vi.importActual<typeof import("./session.js")>("./session.js");
  const createWaSocket = vi.fn(async (_printQr: boolean, _verbose: boolean, opts?: { onQr?: (qr: string) => void }) => {
    const sock = { ws: { close: vi.fn() } };
    if (opts?.onQr) {
      setImmediate(() => opts.onQr?.("qr-data"));
    }
    return sock;
  });
  const waitForWaConnection = vi.fn();
  const formatError = vi.fn((err: unknown) => `formatted:${String(err)}`);
  const getStatusCode = vi.fn(
    (err: unknown) =>
      (err as { output?: { statusCode?: number } })?.output?.statusCode ??
      (err as { status?: number })?.status ??
      (err as { error?: { output?: { statusCode?: number } } })?.error?.output?.statusCode,
  );
  const webAuthExists = vi.fn(async () => false);
  const readWebSelfId = vi.fn(() => ({ e164: null, jid: null }));
  const logoutWeb = vi.fn(async () => true);
  const waitForCredsSaveQueueWithTimeout = vi.fn(async () => {});
  return {
    ...actual,
    createWaSocket,
    waitForWaConnection,
    formatError,
    getStatusCode,
    webAuthExists,
    readWebSelfId,
    logoutWeb,
    waitForCredsSaveQueueWithTimeout,
  };
});

vi.mock("./qr-image.js", () => ({
  renderQrPngBase64: vi.fn(async () => "base64"),
}));

const createWaSocketMock = vi.mocked(createWaSocket);
const waitForWaConnectionMock = vi.mocked(waitForWaConnection);
const waitForCredsSaveQueueWithTimeoutMock = vi.mocked(waitForCredsSaveQueueWithTimeout);
const logoutWebMock = vi.mocked(logoutWeb);

async function flushTasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("login-qr", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // waitForWaConnection has no useful factory default; keep it pending so the
    // login waiter can attach without throwing until a test opts into a
    // resolution/rejection. mockReset also clears any leftover `*Once` queue.
    waitForWaConnectionMock.mockReset();
    waitForWaConnectionMock.mockReturnValue(new Promise<void>(() => {}));
  });

  it("serves the latest QR rotation on a repeat start, not the stale first code", async () => {
    let capturedOnQr: ((qr: string) => void) | undefined;
    createWaSocketMock.mockImplementationOnce(
      async (_printQr: boolean, _verbose: boolean, opts?: { onQr?: (qr: string) => void }) => {
        capturedOnQr = opts?.onQr;
        opts?.onQr?.("qr-1");
        return { ws: { close: vi.fn() } } as unknown as Awaited<ReturnType<typeof createWaSocket>>;
      },
    );
    const renderMock = vi.mocked(renderQrPngBase64);
    // Unique account so this test's module-global active-login state doesn't leak
    // into sibling tests that expect a clean slate.
    const accountId = "acct-rotation";

    const first = await startWebLoginWithQr({ timeoutMs: 5000, accountId });
    expect(first.qrDataUrl).toBe("data:image/png;base64,base64");
    expect(renderMock).toHaveBeenLastCalledWith("qr-1");

    // WhatsApp rotates the QR (~every 20s) while we wait for the scan.
    capturedOnQr?.("qr-2");

    // A repeat start within the TTL must re-render the CURRENT code, not the
    // stale first one, and must not spin up a second socket.
    const second = await startWebLoginWithQr({ timeoutMs: 5000, accountId });
    expect(second.qrDataUrl).toBe("data:image/png;base64,base64");
    expect(renderMock).toHaveBeenLastCalledWith("qr-2");
    expect(createWaSocketMock).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a dead login socket; starts a fresh one", async () => {
    // First socket emits a QR then its connection closes (error recorded on the
    // active login by the waiter).
    createWaSocketMock.mockImplementationOnce(
      async (_printQr: boolean, _verbose: boolean, opts?: { onQr?: (qr: string) => void }) => {
        opts?.onQr?.("qr-dead");
        return { ws: { close: vi.fn() } } as unknown as Awaited<ReturnType<typeof createWaSocket>>;
      },
    );
    waitForWaConnectionMock.mockRejectedValueOnce(new Error("Connection closed"));
    const accountId = "acct-dead";

    await startWebLoginWithQr({ timeoutMs: 5000, accountId });
    await flushTasks();
    await flushTasks();

    // The active login now has an error; a repeat start must NOT reuse it.
    await startWebLoginWithQr({ timeoutMs: 5000, accountId });
    expect(createWaSocketMock).toHaveBeenCalledTimes(2);
  });

  it("restarts login once on status 515 and completes", async () => {
    let releaseCredsFlush: (() => void) | undefined;
    const credsFlushGate = new Promise<void>((resolve) => {
      releaseCredsFlush = resolve;
    });
    waitForWaConnectionMock
      // Baileys v7 wraps the error: { error: BoomError(515) }
      .mockRejectedValueOnce({ error: { output: { statusCode: 515 } } })
      .mockResolvedValueOnce(undefined);
    waitForCredsSaveQueueWithTimeoutMock.mockReturnValueOnce(credsFlushGate);

    const start = await startWebLoginWithQr({ timeoutMs: 5000 });
    expect(start.qrDataUrl).toBe("data:image/png;base64,base64");

    const resultPromise = waitForWebLogin({ timeoutMs: 5000 });
    await flushTasks();
    await flushTasks();

    expect(createWaSocketMock).toHaveBeenCalledTimes(1);
    expect(waitForCredsSaveQueueWithTimeoutMock).toHaveBeenCalledOnce();
    expect(waitForCredsSaveQueueWithTimeoutMock).toHaveBeenCalledWith(expect.any(String));

    releaseCredsFlush?.();
    const result = await resultPromise;

    expect(result.connected).toBe(true);
    expect(createWaSocketMock).toHaveBeenCalledTimes(2);
    expect(logoutWebMock).not.toHaveBeenCalled();
  });

  it("answers 'still waiting' at its deadline while the QR has not been scanned", async () => {
    const accountId = "acct-still-waiting";
    await startWebLoginWithQr({ timeoutMs: 5000, accountId });
    vi.useFakeTimers();
    try {
      let settled = false;
      const resultPromise = waitForWebLogin({ timeoutMs: 1000, accountId }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(resultPromise).resolves.toEqual({
        connected: false,
        message: expect.stringContaining("Still waiting for the QR scan"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes the link event-driven on a 515 with no active wait", async () => {
    // The bug this guards: the 515 restart-required + go-live used to live only in
    // waitForWebLogin's poll loop, so if pairing completed after the wait call
    // returned, nothing drove it and the link stuck half-paired. Here we NEVER call
    // waitForWebLogin — the socket's own handler must restart and bring the monitor
    // online on its own.
    const startAccount = vi.fn(async () => {});
    (globalThis as { __g1_startChannelAccount?: unknown }).__g1_startChannelAccount = startAccount;
    try {
      waitForWaConnectionMock
        .mockRejectedValueOnce({ error: { output: { statusCode: 515 } } }) // pairing 515
        .mockResolvedValueOnce(undefined); // reconnected socket opens
      const accountId = "acct-evt";

      await startWebLoginWithQr({ timeoutMs: 5000, accountId });
      // No waitForWebLogin poll — let the event-driven handler complete the link.
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(createWaSocketMock).toHaveBeenCalledTimes(2); // original + 515 restart
      expect(startAccount).toHaveBeenCalledWith("whatsapp", accountId); // monitor brought online
    } finally {
      delete (globalThis as { __g1_startChannelAccount?: unknown }).__g1_startChannelAccount;
    }
  });

  it("waitForWebLogin reports Linked when go-live completed before the poll", async () => {
    // Regression guard: goLiveAfterLogin used to delete the login, so a wait call
    // that ran AFTER the event-driven handoff reported "no active login" for a link
    // that had actually succeeded. The entry is now retained with connected=true.
    const startAccount = vi.fn(async () => {});
    (globalThis as { __g1_startChannelAccount?: unknown }).__g1_startChannelAccount = startAccount;
    try {
      waitForWaConnectionMock
        .mockRejectedValueOnce({ error: { output: { statusCode: 515 } } })
        .mockResolvedValueOnce(undefined);
      const accountId = "acct-golive-wait";

      await startWebLoginWithQr({ timeoutMs: 5000, accountId });
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 20)); // let go-live finish first
      }

      const result = await waitForWebLogin({ timeoutMs: 5000, accountId });
      expect(result.connected).toBe(true);
    } finally {
      delete (globalThis as { __g1_startChannelAccount?: unknown }).__g1_startChannelAccount;
    }
  });
});
