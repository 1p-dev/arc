/**
 * Shared loopback runtime client helper for callers that need to drive runtime
 * RPCs (sessions.*, models.*, ...) rather than in-process functions.
 *
 * ALWAYS uses loopback. These callers run in the same process and pod as the
 * runtime, so the right address for this client is 127.0.0.1, period. On k8s
 * tenants PLAYER_ONE_GATEWAY_LISTEN_URL is set to the public URL (e.g. https://ai.example.com)
 * for the UI and Player One auth client to read. If we honour it here, the client tries to
 * open a WebSocket through Cloudflare which returns HTTP 200 instead of a
 * 101 upgrade and every RPC fails with
 * "gateway_error: Unexpected server response: 200".
 *
 * Single-shot per call: open, run, close. Acceptable for tool workloads
 * (low single-digit calls per session); revisit if this turns into a hot path.
 */

import { GatewayClient } from "../client.js";
import {
  isLoopbackGatewayUrl,
  isPreConnectHandshakeTimeoutClose,
  LOOPBACK_HANDSHAKE_RETRY_BACKOFF_MS,
  LOOPBACK_HANDSHAKE_RETRY_MAX,
} from "../handshake-retry.js";

class PreConnectHandshakeTimeoutError extends Error {}

export async function withLoopbackGateway<T>(
  fn: (client: LoopbackGatewayClient) => Promise<T>,
  opts: { requestTimeoutMs?: number; handshakeRetryBackoffMs?: number } = {},
): Promise<T> {
  const port = process.env.PLAYER_ONE_GATEWAY_PORT?.trim() || "18789";
  const url = `ws://127.0.0.1:${port}`;
  const token = process.env.PLAYER_ONE_GATEWAY_TOKEN?.trim() || process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN?.trim();
  if (!token) {
    throw new Error("PLAYER_ONE_GATEWAY_TOKEN is not set in the plugin environment");
  }
  const client = await connectGatewayClient({
    url,
    token,
    requestTimeoutMs: opts.requestTimeoutMs ?? 30_000,
    ...(opts.handshakeRetryBackoffMs !== undefined ? { handshakeRetryBackoffMs: opts.handshakeRetryBackoffMs } : {}),
  });
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

/**
 * Open a one-shot loopback runtime client authenticated as an admin operator.
 *
 * Exposed for the temporary session-recovery tools in
 * `agents/tools/sessions/session-recovery.ts` (old tracker #74).
 * Drop the `export` back to default visibility when those tools are removed.
 */
export const DEFAULT_LOOPBACK_ADMIN_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
] as const;

export async function connectGatewayClient(params: {
  url: string;
  token?: string;
  requestTimeoutMs: number;
  handshakeRetryBackoffMs?: number;
  scopes?: readonly string[];
}): Promise<LoopbackGatewayClient> {
  const client = new LoopbackGatewayClient(params);
  await client.connect();
  return client;
}

export class LoopbackGatewayClient {
  private client: GatewayClient | null = null;
  private connected = false;

  constructor(
    private readonly options: {
      url: string;
      token?: string;
      requestTimeoutMs: number;
      handshakeRetryBackoffMs?: number;
      scopes?: readonly string[];
    },
  ) {}

  async connect(): Promise<void> {
    const maxAttempts = isLoopbackGatewayUrl(this.options.url) ? 1 + LOOPBACK_HANDSHAKE_RETRY_MAX : 1;
    const backoffMs = this.options.handshakeRetryBackoffMs ?? LOOPBACK_HANDSHAKE_RETRY_BACKOFF_MS;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.connectOnce();
        return;
      } catch (err) {
        if (err instanceof PreConnectHandshakeTimeoutError && attempt + 1 < maxAttempts) {
          if (backoffMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
          }
          continue;
        }
        throw err;
      }
    }
  }

  private connectOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (err?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        if (err) {
          this.client?.stop();
          this.client = null;
          reject(err);
          return;
        }
        this.connected = true;
        resolve();
      };
      timer = setTimeout(() => {
        finish(new Error("loopback gateway client connect timed out"));
      }, this.options.requestTimeoutMs);

      // GatewayClient owns the canonical <state>/identity/device.json identity,
      // current signature protocol, and device-token persistence. Keeping those
      // responsibilities here previously created a second "node" system device.
      this.client = new GatewayClient({
        url: this.options.url,
        token: this.options.token, // secret-scan-ok
        requestTimeoutMs: this.options.requestTimeoutMs,
        clientName: "gateway-client",
        clientDisplayName: "Player One Internal Network",
        clientVersion: "0.1.0",
        mode: "backend",
        role: "operator",
        scopes: [...(this.options.scopes ?? DEFAULT_LOOPBACK_ADMIN_SCOPES)],
        caps: ["tool-events"],
        onHelloOk: () => finish(),
        onConnectError: (err) => finish(err),
        onClose: (code, reason) => {
          this.connected = false;
          if (!settled) {
            const message = `loopback gateway closed: ${code} ${reason}`.trim();
            finish(
              isPreConnectHandshakeTimeoutClose(code, reason)
                ? new PreConnectHandshakeTimeoutError(message)
                : new Error(message),
            );
          }
        },
      });
      this.client.start();
    });
  }

  request<T>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number | null } = {},
  ): Promise<T> {
    if (!this.connected || !this.client) {
      throw new Error("loopback gateway is not connected");
    }
    return this.client.request<T>(method, params, opts);
  }

  close(): void {
    this.client?.stop();
    this.client = null;
    this.connected = false;
  }
}
