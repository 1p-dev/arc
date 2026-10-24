import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * The gateway's loopback token endpoint for memory-only rclone children.
 *
 * A Dropbox, OneDrive or Box remote is handed to rclone with a short-lived
 * access token and, in place of a refresh token, an opaque lease; its
 * `token_url` points here. When rclone's token runs out it posts the lease, and
 * the broker refreshes through the connection service, which re-checks Vault
 * and is the only place the real refresh token is ever spent (Box refresh
 * tokens work once, so a child refreshing on its own would void the copy in
 * Vault). The child never holds the client secret or the refresh token.
 *
 * A lease belongs to one operation and dies with it: released when the child
 * exits, and capped in any case. The listener binds 127.0.0.1 only and refuses
 * anything that arrived through a proxy.
 */

const log = createSubsystemLogger("workspace-sync");

const MAX_BODY_BYTES = 8 * 1_024;
const DEFAULT_LEASE_LIFETIME_MS = 12 * 60 * 60_000;

export type BrokerLeaseScope = {
  provider: string;
  connectionId: string;
  projectId: string;
  operationId: string;
};

export type BrokerRefresh = (
  scope: BrokerLeaseScope,
  forceRefresh: boolean,
) => Promise<{ accessToken: string; expiresAt: number }>;

type Lease = BrokerLeaseScope & {
  expiresAt: number;
  lastServed?: string;
  inFlight?: Promise<{ accessToken: string; expiresAt: number }>;
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::ffff:127.0.0.1" || address === "::1";
}

function reply(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  res.statusCode = statusCode;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) {
      return undefined;
    }
    chunks.push(buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export class RcloneTokenBroker {
  readonly #refresh: BrokerRefresh;
  readonly #now: () => number;
  readonly #leases = new Map<string, Lease>();
  #listening?: Promise<string>;
  #server?: Server;

  constructor(options: { refresh: BrokerRefresh; now?: () => number }) {
    this.#refresh = options.refresh;
    this.#now = options.now ?? Date.now;
  }

  /** A fresh lease for one operation, with the token the child starts from recorded as served. */
  async issue(
    scope: BrokerLeaseScope & { initialAccessToken: string; lifetimeMs?: number },
  ): Promise<{ lease: string; tokenUrl: string }> {
    const tokenUrl = await this.#listen();
    const lease = randomBytes(32).toString("base64url");
    this.#leases.set(digest(lease), {
      provider: scope.provider,
      connectionId: scope.connectionId,
      projectId: scope.projectId,
      operationId: scope.operationId,
      expiresAt: this.#now() + (scope.lifetimeMs ?? DEFAULT_LEASE_LIFETIME_MS),
      lastServed: digest(scope.initialAccessToken),
    });
    return { lease, tokenUrl };
  }

  release(lease: string): void {
    this.#leases.delete(digest(lease));
  }

  releaseOperation(operationId: string): void {
    for (const [key, lease] of this.#leases) {
      if (lease.operationId === operationId) {
        this.#leases.delete(key);
      }
    }
  }

  activeLeaseCount(): number {
    return this.#leases.size;
  }

  async close(): Promise<void> {
    this.#leases.clear();
    const server = this.#server;
    this.#server = undefined;
    this.#listening = undefined;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  async #listen(): Promise<string> {
    this.#listening ??= new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => void this.#handle(req, res));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        this.#server = server;
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/token`);
      });
    });
    try {
      return await this.#listening;
    } catch (error) {
      this.#listening = undefined;
      throw error;
    }
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (
        !isLoopback(req.socket.remoteAddress) ||
        req.headers.forwarded !== undefined ||
        req.headers["x-forwarded-for"] !== undefined
      ) {
        reply(res, 403, { error: "access_denied" });
        return;
      }
      if (req.method !== "POST" || new URL(req.url ?? "/", "http://127.0.0.1").pathname !== "/token") {
        reply(res, 404, { error: "not_found" });
        return;
      }
      const form = await readForm(req);
      const presented = form?.get("refresh_token") ?? "";
      if (!form || form.get("grant_type") !== "refresh_token" || !presented) {
        reply(res, 400, { error: "invalid_request" });
        return;
      }
      const key = digest(presented);
      const lease = this.#leases.get(key);
      if (!lease || lease.expiresAt <= this.#now()) {
        this.#leases.delete(key);
        reply(res, 400, { error: "invalid_grant" });
        return;
      }
      lease.inFlight ??= this.#serve(lease).finally(() => {
        lease.inFlight = undefined;
      });
      const token = await lease.inFlight;
      reply(res, 200, {
        access_token: token.accessToken, // secret-scan-ok: short-lived token for the child that holds the lease
        token_type: "Bearer",
        expires_in: Math.max(1, Math.floor((token.expiresAt - this.#now()) / 1_000)),
        refresh_token: presented, // secret-scan-ok: the lease the child already holds
      });
    } catch (error) {
      const reconnect = error instanceof Error && error.message.includes("needs to be reconnected");
      log.warn(`evt=rclone-token-broker-refused reason=${reconnect ? "reconnect_required" : "refresh_failed"}`);
      if (!res.headersSent) {
        reply(res, reconnect ? 400 : 503, { error: reconnect ? "invalid_grant" : "temporarily_unavailable" });
      }
    }
  }

  /** rclone asks again only when it holds a token it believes is spent, so a repeat is refreshed for real. */
  async #serve(lease: Lease): Promise<{ accessToken: string; expiresAt: number }> {
    let token = await this.#refresh(lease, false);
    if (digest(token.accessToken) === lease.lastServed) {
      token = await this.#refresh(lease, true);
    }
    lease.lastServed = digest(token.accessToken);
    return token;
  }
}
