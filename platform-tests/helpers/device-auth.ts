/**
 * Low-level device-auth WebSocket connect for tests.
 *
 * The player-one-test `GatewayTestClient` always presents `auth.token` (the shared
 * master runtime token). To exercise the per-device flow we need to connect
 * presenting a `bootstrapToken` or `deviceToken` instead. This helper mirrors
 * the runtime's v3 device-auth handshake (Ed25519-signed connect challenge) and
 * lets a test choose which credential field to send.
 *
 * Uses Node's global WebSocket (Node 22+) so it needs no extra dependency.
 * See platform-tests/player-one-test/dist/gateway-client.js for the reference handshake and
 * ui/src/gateway/client.ts for the production client.
 */
import {
  randomUUID,
  createHash,
  generateKeyPairSync,
  createPublicKey,
  createPrivateKey,
  sign,
} from "crypto";

// Node 22+ ships a global WebSocket (WHATWG API). Typed loosely -- the global
// type may not be present in every @types/node version.
const WS: any = (globalThis as any).WebSocket;

const PROTOCOL = 3;
const ROLE = "operator";
const SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.pairing",
];
const CLIENT = { id: "gateway-client", version: "0.1.0", platform: "node", mode: "backend" };
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function b64url(buf: Buffer): string {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

export type TestDeviceIdentity = { deviceId: string; publicKey: string; privateKeyPem: string };

/** Generate a fresh Ed25519 device identity (deviceId = SHA-256 of the raw public key). */
export function generateDeviceIdentity(): TestDeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spki = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  const raw =
    spki.length === ED25519_SPKI_PREFIX.length + 32 &&
    spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
      ? spki.subarray(ED25519_SPKI_PREFIX.length)
      : spki;
  const deviceId = createHash("sha256").update(raw).digest("hex");
  return { deviceId, publicKey: b64url(raw), privateKeyPem };
}

function buildDeviceAuthPayload(p: {
  deviceId: string;
  signedAtMs: number;
  token: string;
  nonce: string;
}): string {
  return [
    "v2",
    p.deviceId,
    CLIENT.id,
    CLIENT.mode,
    ROLE,
    SCOPES.join(","),
    String(p.signedAtMs),
    p.token,
    p.nonce,
  ].join("|");
}

/** The credential field to present in the connect frame's `auth`. */
export type AuthField =
  | { token: string }
  | { bootstrapToken: string }
  | { deviceToken: string }
  | Record<string, never>;

function credentialValue(auth: AuthField): string {
  if ("token" in auth && auth.token) return auth.token;
  if ("bootstrapToken" in auth && auth.bootstrapToken) return auth.bootstrapToken;
  if ("deviceToken" in auth && auth.deviceToken) return auth.deviceToken;
  return "";
}

function frameText(data: unknown): string {
  return typeof data === "string" ? data : String(data);
}

function signedConnectFrame(identity: TestDeviceIdentity, auth: AuthField, nonce: string, connectId: string) {
  const signedAtMs = Date.now();
  const payload = buildDeviceAuthPayload({
    deviceId: identity.deviceId,
    signedAtMs,
    token: credentialValue(auth),
    nonce,
  });
  const signature = b64url(sign(null, Buffer.from(payload, "utf8"), createPrivateKey(identity.privateKeyPem)));
  return JSON.stringify({
    type: "req",
    id: connectId,
    method: "connect",
    params: {
      minProtocol: PROTOCOL,
      maxProtocol: PROTOCOL,
      client: CLIENT,
      role: ROLE,
      scopes: SCOPES,
      caps: ["tool-events"],
      auth,
      device: {
        id: identity.deviceId,
        publicKey: identity.publicKey,
        signature,
        signedAt: signedAtMs,
        nonce,
      },
    },
  });
}

export type ConnectResult =
  | { ok: true; hello: any }
  | { ok: false; code: string; message: string; details?: any };

/**
 * Perform a single connect handshake with the given identity + credential field.
 * Resolves with the hello payload on success, or { ok:false, code, message } on
 * a connect-error response OR a socket close (e.g. "device revoked"). Always
 * closes the socket before resolving.
 */
export function deviceConnect(
  wsUrl: string,
  identity: TestDeviceIdentity,
  auth: AuthField,
  timeoutMs = 15_000,
): Promise<ConnectResult> {
  return new Promise((resolveP) => {
    const ws = new WS(wsUrl);
    const connectId = randomUUID();
    let settled = false;
    const finish = (r: ConnectResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolveP(r);
    };
    const timer = setTimeout(() => finish({ ok: false, code: "TIMEOUT", message: "connect timed out" }), timeoutMs);

    ws.addEventListener("error", () => finish({ ok: false, code: "WS_ERROR", message: "socket error" }));
    ws.addEventListener("close", (ev: any) =>
      finish({ ok: false, code: String(ev?.code ?? "CLOSED"), message: String(ev?.reason ?? "") }),
    );
    ws.addEventListener("message", (ev: any) => {
      let frame: any;
      try {
        frame = JSON.parse(frameText(ev.data));
      } catch {
        return;
      }
      if (frame.event === "connect.challenge") {
        ws.send(signedConnectFrame(identity, auth, String(frame.payload?.nonce ?? "").trim(), connectId));
        return;
      }
      if (frame.id === connectId) {
        if (frame.error) {
          finish({
            ok: false,
            code: frame.error.code ?? "ERROR",
            message: frame.error.message ?? "",
            details: frame.error.details,
          });
        } else if (frame.payload) {
          finish({ ok: true, hello: frame.payload });
        }
      }
    });
  });
}

/**
 * A persistent device-auth runtime client: connects presenting a chosen
 * credential (bootstrap or device token) and then supports request() RPC. Use
 * this when a test must act as an operator on a device-auth-enabled runtime --
 * e.g. to revoke a device -- where the shared-token GatewayTestClient cannot
 * pair its own device.
 */
export class GatewayDeviceClient {
  private ws: any = null;
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: any }>();
  private connectId = randomUUID();
  hello: any = null;

  constructor(
    private wsUrl: string,
    private identity: TestDeviceIdentity,
    private auth: AuthField,
    private timeoutMs = 15_000,
  ) {}

  connect(): Promise<any> {
    return new Promise((resolve, reject) => {
      const ws = new WS(this.wsUrl);
      this.ws = ws;
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(e);
      };
      const timer = setTimeout(() => fail(new Error("connect timed out")), this.timeoutMs);
      ws.addEventListener("error", () => fail(new Error("socket error")));
      ws.addEventListener("close", (ev: any) => fail(new Error(`closed ${ev?.code} ${ev?.reason ?? ""}`)));
      ws.addEventListener("message", (ev: any) => {
        let frame: any;
        try {
          frame = JSON.parse(frameText(ev.data));
        } catch {
          return;
        }
        if (frame.event === "connect.challenge") {
          ws.send(signedConnectFrame(this.identity, this.auth, String(frame.payload?.nonce ?? "").trim(), this.connectId));
          return;
        }
        if (frame.id === this.connectId && !settled) {
          settled = true;
          clearTimeout(timer);
          if (frame.error) fail(new Error(`${frame.error.code}: ${frame.error.message}`));
          else {
            this.hello = frame.payload;
            resolve(frame.payload);
          }
          return;
        }
        if (frame.id && this.pending.has(frame.id)) {
          const p = this.pending.get(frame.id)!;
          this.pending.delete(frame.id);
          clearTimeout(p.timer);
          if (frame.error) p.reject(new Error(`${frame.error.code}: ${frame.error.message}`));
          else p.resolve(frame.payload);
        }
      });
    });
  }

  request<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws?.send(JSON.stringify({ type: "req", id, method, params }));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}
