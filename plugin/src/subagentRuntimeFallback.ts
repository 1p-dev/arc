import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

type SubagentRunRequest = {
  sessionKey: string;
  message: string;
  deliver?: boolean;
  idempotencyKey?: string;
  agentId?: string;
};

type SubagentBackend = {
  kind: "plugin-runtime" | "loopback-gateway";
  run: (request: SubagentRunRequest) => Promise<{ runId: string }>;
  waitForRun: (params: { runId: string; timeoutMs?: number }) => Promise<{ status: "ok" | "error" | "timeout"; error?: string }>;
  getSessionMessages: (params: { sessionKey: string; limit?: number }) => Promise<{ messages: unknown[] }>;
  close: () => Promise<void>;
};

type PluginApiLike = {
  runtime: {
    subagent: {
      run: (request: {
        sessionKey: string;
        message: string;
        provider?: string;
        model?: string;
        extraSystemPrompt?: string;
        lane?: string;
        deliver?: boolean;
        idempotencyKey?: string;
        agentId?: string;
      }) => Promise<{ runId: string }>;
      waitForRun: (params: { runId: string; timeoutMs?: number }) => Promise<{ status: "ok" | "error" | "timeout"; error?: string }>;
      getSessionMessages: (params: { sessionKey: string; limit?: number }) => Promise<{ messages: unknown[] }>;
    };
  };
};

export function createPluginSubagentBackend(api: PluginApiLike): SubagentBackend {
  return {
    kind: "plugin-runtime",
    run: (request) => api.runtime.subagent.run(request),
    waitForRun: (params) => api.runtime.subagent.waitForRun(params),
    getSessionMessages: (params) => api.runtime.subagent.getSessionMessages(params),
    close: async () => undefined,
  };
}

export function shouldFallbackToLoopbackSubagent(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /subagent methods are only available during a gateway request|requires a gateway request scope|No scope set/i.test(message);
}

export async function createLoopbackGatewaySubagentBackend(params: {
  requestTimeoutMs?: number;
} = {}): Promise<SubagentBackend> {
  const port = process.env.OPENCLAW_GATEWAY_PORT?.trim() || "18789";
  const url = process.env.FLOWDOWN_AGENT_GATEWAY_WS_URL?.trim() || `ws://127.0.0.1:${port}`;
  const token = process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN?.trim() || process.env.OPENCLAW_GATEWAY_TOKEN?.trim();
  const client = await connectGatewayClient({
    url,
    token,
    requestTimeoutMs: params.requestTimeoutMs ?? 30_000,
  });

  return {
    kind: "loopback-gateway",
    async run(request) {
      const payload = await client.request<{ runId?: string }>("agent", {
        sessionKey: request.sessionKey,
        message: request.message,
        deliver: request.deliver ?? true,
        ...(request.agentId ? { agentId: request.agentId } : {}),
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
      });
      if (typeof payload?.runId !== "string" || !payload.runId) {
        throw new Error("Gateway agent method returned an invalid runId.");
      }
      return { runId: payload.runId };
    },
    async waitForRun(waitParams) {
      const timeoutMs = waitParams.timeoutMs == null ? null : waitParams.timeoutMs + 5_000;
      const payload = await client.request<{ status?: string; error?: string }>("agent.wait", {
        runId: waitParams.runId,
        ...(waitParams.timeoutMs != null ? { timeoutMs: waitParams.timeoutMs } : {}),
      }, { timeoutMs });
      if (payload?.status !== "ok" && payload?.status !== "error" && payload?.status !== "timeout") {
        throw new Error(`Gateway agent.wait returned unexpected status: ${payload?.status}`);
      }
      return {
        status: payload.status,
        ...(typeof payload.error === "string" && payload.error ? { error: payload.error } : {}),
      };
    },
    async getSessionMessages(sessionParams) {
      const payload = await client.request<{ messages?: unknown[] }>("sessions.get", {
        key: sessionParams.sessionKey,
        ...(sessionParams.limit != null ? { limit: sessionParams.limit } : {}),
      });
      return { messages: Array.isArray(payload?.messages) ? payload.messages : [] };
    },
    close: async () => {
      client.close();
    },
  };
}

/**
 * Open a one-shot loopback gateway client authenticated as an admin operator.
 * Exposed for the temporary session-recovery tools in `tools/session-recovery.ts`
 * (agency-agent/agency-agent#66). Drop the `export` back to default visibility
 * when those tools are removed.
 */
export async function connectGatewayClient(params: {
  url: string;
  token?: string;
  requestTimeoutMs: number;
}): Promise<LoopbackGatewayClient> {
  const client = new LoopbackGatewayClient(params);
  await client.connect();
  return client;
}

export class LoopbackGatewayClient {
  private ws: WebSocket | null = null;
  private connected = false;
  private pending = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout> | null;
    method: string;
  }>();

  constructor(private readonly options: {
    url: string;
    token?: string;
    requestTimeoutMs: number;
  }) {}

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.options.url);
      this.ws = ws;
      let settled = false;
      const connectId = randomUUID();
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        finish(new Error("loopback gateway client connect timed out"));
        this.close();
      }, this.options.requestTimeoutMs);

      ws.on("open", () => undefined);
      ws.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      ws.on("close", (code, reason) => {
        this.connected = false;
        const error = new Error(`loopback gateway closed: ${code} ${reason.toString()}`.trim());
        if (!settled) finish(error);
        for (const [id, req] of this.pending.entries()) {
          if (req.timer) clearTimeout(req.timer);
          req.reject(error);
          this.pending.delete(id);
        }
      });
      ws.on("message", (data) => {
        let frame: any;
        try {
          frame = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (frame?.type === "event" && frame.event === "connect.challenge") {
          const nonce = typeof frame.payload?.nonce === "string" ? frame.payload.nonce : "";
          this.sendConnect(connectId, nonce);
          return;
        }
        if (frame?.type === "res" && frame.id === connectId) {
          if (!frame.ok) {
            const detail = frame.error?.details ? ` ${JSON.stringify(frame.error.details)}` : "";
            finish(new Error(`${frame.error?.message ?? "loopback gateway connect failed"}${detail}`));
            return;
          }
          this.connected = true;
          finish();
          return;
        }
        if (frame?.type === "res" && frame.id) {
          this.handleResponse(frame);
        }
      });
    });
  }

  request<T>(method: string, params: Record<string, unknown> = {}, opts: { timeoutMs?: number | null } = {}): Promise<T> {
    if (!this.connected) throw new Error("loopback gateway is not connected");
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = opts.timeoutMs === null ? null : opts.timeoutMs ?? this.options.requestTimeoutMs;
      const timer = timeoutMs == null
        ? null
        : setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`loopback gateway request timed out: ${method}`));
          }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
      });
      this.ws?.send(JSON.stringify({ type: "req", id, method, params }));
    });
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      // Best effort.
    }
    this.ws = null;
    this.connected = false;
  }

  private sendConnect(id: string, nonce: string): void {
    this.ws?.send(JSON.stringify({
      type: "req",
      id,
      method: "connect",
      params: {
        minProtocol: 3,
        maxProtocol: 3,
        client: {
          id: "gateway-client",
          version: "0.1.0",
          platform: "node",
          mode: "backend",
        },
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals"],
        caps: ["tool-events"],
        auth: this.options.token ? { token: this.options.token } : {},
        device: createDeviceAuth(this.options.token ?? "", nonce),
      },
    }));
  }

  private handleResponse(frame: any): void {
    const req = this.pending.get(frame.id);
    if (!req) return;
    if (req.timer) clearTimeout(req.timer);
    this.pending.delete(frame.id);
    if (frame.ok) {
      req.resolve(frame.payload);
      return;
    }
    req.reject(new Error(frame.error?.message ?? `gateway error: ${req.method}`));
  }
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

type StoredDeviceIdentity = {
  deviceId: string;
  publicKey: string;
  privateKeyPem: string;
};

function loadOrCreateDeviceIdentity(): StoredDeviceIdentity {
  const filePath = process.env.FLOWDOWN_AGENT_DEVICE_IDENTITY_PATH?.trim()
    || path.join(os.homedir(), ".openclaw", "flowdown-runtime-device.json");
  try {
    const stored = JSON.parse(fs.readFileSync(filePath, "utf8")) as StoredDeviceIdentity;
    if (stored.deviceId && stored.publicKey && stored.privateKeyPem) return stored;
  } catch {
    // Missing or invalid; replace below.
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyRaw = derivePublicKeyRaw(publicKeyPem);
  const deviceId = createHash("sha256").update(publicKeyRaw).digest("hex");
  const identity = {
    deviceId,
    publicKey: base64UrlEncode(publicKeyRaw),
    privateKeyPem,
  };
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(identity, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    // The in-memory identity can still work for this process.
  }
  return identity;
}

function createDeviceAuth(token: string, nonce: string): Record<string, unknown> {
  const identity = loadOrCreateDeviceIdentity();
  const signedAt = Date.now();
  const payload = [
    "v2",
    identity.deviceId,
    "gateway-client",
    "backend",
    "operator",
    "operator.admin,operator.read,operator.write,operator.approvals",
    String(signedAt),
    token,
    nonce,
  ].join("|");
  const key = createPrivateKey(identity.privateKeyPem);
  const signature = sign(null, Buffer.from(payload, "utf8"), key);
  return {
    id: identity.deviceId,
    publicKey: identity.publicKey,
    signature: base64UrlEncode(signature),
    signedAt,
    nonce,
  };
}

function derivePublicKeyRaw(publicKeyPem: string): Buffer {
  const key = createPublicKey(publicKeyPem);
  const spki = key.export({ type: "spki", format: "der" });
  if (
    spki.length === ED25519_SPKI_PREFIX.length + 32 &&
    spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
  ) {
    return spki.subarray(ED25519_SPKI_PREFIX.length);
  }
  return spki;
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}
