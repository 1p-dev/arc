import { beforeEach, describe, expect, it, vi } from "vitest";
import { startWebLoginWithQr, waitForWebLogin } from "./login-qr.js";
import { renderQrPngBase64 } from "./qr-image.js";
import {
  createWaSocket,
  logoutWeb,
  waitForCredsSaveQueueWithTimeout,
  waitForWaConnection,
} from "./session.js";

vi.mock("./session.js", async () => {
  const actual = await vi.importActual<typeof import("./session.js")>("./session.js");
  const createWaSocket = vi.fn(
    async (_printQr: boolean, _verbose: boolean, opts?: { onQr?: (qr: string) => void }) => {
      const sock = { ws: { close: vi.fn() } };
      if (opts?.onQr) {
        setImmediate(() => opts.onQr?.("qr-data"));
      }
      return sock;
    },
  );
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
});
