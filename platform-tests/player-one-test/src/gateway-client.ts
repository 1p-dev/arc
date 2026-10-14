/**
 * WebSocket + HTTP client for the Player One runtime.
 *
 * Handles device auth (Ed25519), the v3 protocol handshake,
 * request/response RPC, event subscription, and HTTP tool invocation.
 */

import { randomUUID, createHash, generateKeyPairSync, createPublicKey, createPrivateKey, sign } from "crypto";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import WebSocket from "ws";
import type {
  GatewayFrame,
  HelloPayload,
  DeviceIdentity,
  EventFilter,
  AgentEvent,
  Unsubscribe,
  ToolResult,
} from "./types.js";

const PROTOCOL = 3;
const ROLE = "operator";
const SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.pairing",
];
const CLIENT = {
  id: "gateway-client",
  version: "0.1.0",
  platform: "node",
  mode: "backend" as const,
};

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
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

function generateDeviceIdentity(): DeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyRaw = derivePublicKeyRaw(publicKeyPem);
  const deviceId = createHash("sha256").update(publicKeyRaw).digest("hex");
  return { deviceId, publicKey: base64UrlEncode(publicKeyRaw), privateKeyPem };
}

/**
 * Default path for persisted device identity.
 * Lives alongside the consuming test project (e.g. platform-tests/.test-device.json).
 */
const DEFAULT_IDENTITY_PATH = resolve(process.cwd(), ".test-device.json");

/**
 * Load a persisted device identity from disk, or generate a new one and save it.
 * This avoids a pairing round-trip on every test run.
 */
export function loadOrCreateDeviceIdentity(filePath: string = DEFAULT_IDENTITY_PATH): DeviceIdentity {
  try {
    const raw = readFileSync(filePath, "utf-8");
    const stored = JSON.parse(raw) as DeviceIdentity;
    if (stored.deviceId && stored.publicKey && stored.privateKeyPem) {
      return stored;
    }
  } catch {
    // File missing or malformed -- generate fresh
  }
  const identity = generateDeviceIdentity();
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(identity, null, 2) + "\n", "utf-8");
  } catch {
    // Non-fatal -- identity still works for this run, just won't persist
  }
  return identity;
}

function buildDeviceAuthPayload(params: {
  deviceId: string;
  clientId: string;
  clientMode: string;
  role: string;
  scopes: string[];
  signedAtMs: number;
  token: string;
  nonce: string;
}): string {
  return [
    "v2",
    params.deviceId,
    params.clientId,
    params.clientMode,
    params.role,
    params.scopes.join(","),
    String(params.signedAtMs),
    params.token,
    params.nonce,
  ].join("|");
}

function signDevicePayload(privateKeyPem: string, payload: string): string {
  const key = createPrivateKey(privateKeyPem);
  const sig = sign(null, Buffer.from(payload, "utf8"), key);
  return base64UrlEncode(sig);
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
};

type EventListener = {
  filter: EventFilter;
  handler: (event: AgentEvent) => void;
};

/** Error thrown when the runtime requires device pairing approval. */
export class PairingRequiredError extends Error {
  public readonly requestId: string;
  public readonly deviceId: string;
  constructor(requestId: string, deviceId: string) {
    super(`Device pairing required (requestId: ${requestId}, deviceId: ${deviceId})`);
    this.name = "PairingRequiredError";
    this.requestId = requestId;
    this.deviceId = deviceId;
  }
}

export class GatewayTestClient {
  private wsUrl: string;
  private httpUrl: string;
  private token: string;
  private requestTimeoutMs: number;
  private ws: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private eventListeners: EventListener[] = [];
  private deviceIdentity: DeviceIdentity;
  private connectId: string | null = null;
  private helloPayload: HelloPayload | null = null;
  private connected = false;

  constructor(config: { wsUrl: string; httpUrl: string; token: string; requestTimeoutMs?: number; deviceIdentity?: DeviceIdentity }) {
    this.wsUrl = config.wsUrl;
    this.httpUrl = config.httpUrl;
    this.token = config.token;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 30_000;
    this.deviceIdentity = config.deviceIdentity ?? loadOrCreateDeviceIdentity();
  }

  /** The device ID for this client (needed for pairing approval). */
  get deviceId(): string {
    return this.deviceIdentity.deviceId;
  }

  /** Connect to the runtime over WebSocket. Resolves with the hello payload. */
  async connect(): Promise<HelloPayload> {
    return new Promise<HelloPayload>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      const timeout = setTimeout(() => {
        reject(new Error("WebSocket connection timed out"));
        ws.close();
      }, this.requestTimeoutMs);

      ws.on("error", (err) => {
        clearTimeout(timeout);
        reject(new Error(`WebSocket error: ${err.message}`));
      });

      ws.on("close", (code, reason) => {
        this.connected = false;
        const err = new Error(`WebSocket closed: ${code} ${reason.toString()}`.trim());
        for (const [id, req] of this.pending.entries()) {
          clearTimeout(req.timer);
          req.reject(err);
          this.pending.delete(id);
        }
      });

      ws.on("message", (data) => {
        let frame: GatewayFrame;
        try {
          frame = JSON.parse(data.toString());
        } catch {
          return;
        }

        // Handle events (including connect.challenge)
        if (frame.type === "event") {
          if (frame.event === "connect.challenge") {
            const nonce = (frame.payload as Record<string, unknown>)?.nonce as string;
            if (!nonce?.trim()) {
              clearTimeout(timeout);
              reject(new Error("connect.challenge missing nonce"));
              return;
            }
            this.sendChallenge(nonce.trim());
          } else {
            // Agent events arrive as { event: "agent", payload: { sessionKey, event, ... } }
            // Unwrap the payload so our AgentEvent shape is flat
            if (frame.event === "agent" && frame.payload && typeof frame.payload === "object") {
              this.dispatchEvent(frame.payload as AgentEvent);
            } else {
              this.dispatchEvent({ event: frame.event ?? "", ...(frame.payload as Record<string, unknown> ?? {}) } as AgentEvent);
            }
          }
          return;
        }

        // Handle connect response
        if (frame.type === "res" && frame.id === this.connectId) {
          clearTimeout(timeout);
          if (!frame.ok) {
            // Detect pairing-required error and expose the requestId
            const details = (frame.error as Record<string, unknown>)?.details as Record<string, unknown> | undefined;
            if (details?.code === "PAIRING_REQUIRED" || frame.error?.message === "pairing required") {
              const requestId = (details?.requestId ?? "") as string;
              reject(new PairingRequiredError(requestId, this.deviceIdentity.deviceId));
              return;
            }
            reject(new Error((frame.error?.message) ?? "connect failed"));
            return;
          }
          this.helloPayload = frame.payload as HelloPayload;
          this.connected = true;
          resolve(this.helloPayload);
          return;
        }

        // Handle regular responses
        if (frame.type === "res") {
          this.handleResponse(frame);
        }
      });
    });
  }

  private sendChallenge(nonce: string): void {
    const signedAtMs = Date.now();
    const payload = buildDeviceAuthPayload({
      deviceId: this.deviceIdentity.deviceId,
      clientId: CLIENT.id,
      clientMode: CLIENT.mode,
      role: ROLE,
      scopes: SCOPES,
      signedAtMs,
      token: this.token,
      nonce,
    });
    const signature = signDevicePayload(this.deviceIdentity.privateKeyPem, payload);

    this.connectId = randomUUID();
    this.send({
      type: "req",
      id: this.connectId,
      method: "connect",
      params: {
        minProtocol: PROTOCOL,
        maxProtocol: PROTOCOL,
        client: CLIENT,
        role: ROLE,
        scopes: SCOPES,
        caps: ["tool-events"],
        auth: { token: this.token },
        device: {
          id: this.deviceIdentity.deviceId,
          publicKey: this.deviceIdentity.publicKey,
          signature,
          signedAt: signedAtMs,
          nonce,
        },
      },
    });
  }

  private send(frame: Record<string, unknown>): void {
    this.ws?.send(JSON.stringify(frame));
  }

  private handleResponse(frame: GatewayFrame): void {
    if (!frame.id) return;
    const match = this.pending.get(frame.id);
    if (!match) return;
    clearTimeout(match.timer);
    this.pending.delete(frame.id);
    if (frame.ok) {
      match.resolve(frame.payload);
    } else {
      // Some handlers (notably runtime verbs registered via
      // registerRuntimeMethod) return controlled-failure envelopes as
      // respond(false, {error, message}) — the diagnostic lives in
      // frame.payload, not frame.error. Surface either so tests see
      // something more useful than "runtime error: <method>".
      const payload = frame.payload as { error?: unknown; message?: unknown } | undefined;
      const payloadMessage = typeof payload?.message === "string" ? payload.message : undefined;
      const payloadError = typeof payload?.error === "string" ? payload.error : undefined;
      const detail =
        frame.error?.message
        ?? payloadMessage
        ?? payloadError
        ?? `gateway error: ${match.method}`;
      match.reject(new Error(detail));
    }
  }

  private dispatchEvent(event: AgentEvent): void {
    for (const listener of this.eventListeners) {
      const f = listener.filter;
      if (f.sessionKey && event.sessionKey !== f.sessionKey) continue;
      if (f.runId && event.runId !== f.runId) continue;
      if (f.event && event.event !== f.event) continue;
      listener.handler(event);
    }
  }

  /** Send a WebSocket RPC request and await the response. */
  async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.connected) throw new Error("Not connected -- call connect() first");
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request timed out: ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
      });
      this.send({ type: "req", id, method, params });
    });
  }

  /** Invoke a tool via the HTTP /tools/invoke endpoint.
   *
   * Default sessionKey "agent:coordinator:test-fixtures" maps the request
   * to the coordinator agent's tool policy. Progressive tool disclosure
   * means a bare sessionKey like "test" gets only force-loaded tools;
   * tests need broader access. The coordinator group's COORDINATOR_TOOLS
   * is the smallest single profile that grants BOTH the orchestration
   * surface the admin fixtures need (job_create, run_create, job_status,
   * workspace_*) AND the worker-task tools the task fixtures need
   * (task_add / task_claim / task_complete), so it covers every fixture
   * with one sessionKey. The main agent's profile denies the worker-task
   * tools so it cannot be used here.
   *
   * Callers can override with an explicit sessionKey for tests that need a
   * specific agent context (e.g. forcing a worker session for a particular
   * tool's policy path).
   */
  async invokeTool<T = unknown>(
    toolName: string,
    args: Record<string, unknown> = {},
    sessionKey = "agent:coordinator:test-fixtures",
  ): Promise<T> {
    const response = await fetch(`${this.httpUrl}/tools/invoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ tool: toolName, args, sessionKey }),
    });
    const body = (await response.json().catch(() => ({}))) as ToolResult & Record<string, unknown>;
    if (!response.ok || !body.ok) {
      throw new Error(`Tool invocation failed: ${toolName} (${response.status}) ${JSON.stringify(body)}`);
    }
    // Extract text content -- try each text block for valid JSON (tools may
    // return multiple content blocks where only one is structured data).
    const textBlocks = body.result?.content?.filter((c) => c.type === "text") ?? [];
    for (const block of textBlocks) {
      try {
        return JSON.parse(block.text!) as T;
      } catch {
        // not JSON, try next block
      }
    }
    // No JSON block found -- return first text block as raw string
    if (textBlocks.length > 0) {
      return textBlocks[0].text as T;
    }
    return body.result as T;
  }

  /** Subscribe to runtime agent events with optional filtering. */
  onEvent(filter: EventFilter, handler: (event: AgentEvent) => void): Unsubscribe {
    const listener: EventListener = { filter, handler };
    this.eventListeners.push(listener);
    return () => {
      const idx = this.eventListeners.indexOf(listener);
      if (idx >= 0) this.eventListeners.splice(idx, 1);
    };
  }

  /** Send a user message to an agent session via RPC. */
  async sendMessage(
    sessionKey: string,
    message: string,
    agentId?: string,
  ): Promise<{ runId: string }> {
    const result = await this.request<{ runId: string }>("agent", {
      sessionKey,
      agentId,
      message,
      idempotencyKey: randomUUID(),
    });
    return result;
  }

  /** Whether the WebSocket is connected. */
  get isConnected(): boolean {
    return this.connected;
  }

  /** The hello payload from the connect handshake. */
  get hello(): HelloPayload | null {
    return this.helloPayload;
  }

  /** Close the WebSocket connection. */
  close(): void {
    this.connected = false;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}
