import type {
  ConnectionStatus,
  EventFrame,
  Frame,
  GatewayConfig,
  GatewayPolicy,
  GatewaySnapshot,
  HealthSnapshot,
  HelloPayload,
  ResponseFrame,
  ServerInfo,
} from "./types";
import { describeClientName } from "./client-name";
import { GatewayRequestError, REQUEST_TIMEOUT_MS } from "./requestError";
import { loadConfig, saveConfig } from "./settings";
import {
  loadOrCreateDeviceIdentity,
  signDevicePayload,
  buildDeviceAuthPayload,
  loadDeviceToken,
  saveDeviceTokenStore,
  clearDeviceTokenStore,
  clearAllDeviceTokens,
  clearDeviceIdentity,
  type DeviceIdentity,
  storedDeviceId,
} from "./device-identity";
import { forgetAllTyping } from "@/components/ui-cards/chat/kept-typing";
import { signedFileLinkMessage } from "@/lib/signed-file-link";

// ---------------------------------------------------------------------------
// Pending request tracker
// ---------------------------------------------------------------------------

interface PendingRequest {
  resolve: (res: ResponseFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const SIGNED_URL_WINDOW_SECONDS = 7 * 24 * 60 * 60;

// ---------------------------------------------------------------------------
// Reconnect backoff
// ---------------------------------------------------------------------------

const BACKOFF_BASE_MS = 1000;
// Cap the gap between reconnect attempts at ~7s. The early attempts still ramp
// (1s, 2s, 4s) so a brief blip recovers fast, but steady-state we keep probing
// every 7s rather than letting the backoff stretch to half a minute -- a
// dropped connection should come back promptly once the runtime is reachable.
const BACKOFF_MAX_MS = 7_000;

function backoffDelay(attempt: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
}

// ---------------------------------------------------------------------------
// Liveness deadlines
// ---------------------------------------------------------------------------

/**
 * How long one connection attempt may take, from opening the socket to the
 * runtime's answer to the connect request, before the client gives up on that
 * socket and tries again.
 *
 * Nothing else bounds the handshake. The dead-tick deadline only starts once
 * the runtime has said hello, and a socket that goes dead mid-handshake (a
 * phone suspending the app, or switching network, just as it reconnects)
 * delivers no close event, so the client sat on "Connecting" or "Reconnecting"
 * until the app was restarted. The runtime itself drops a handshake that has
 * not finished within 10s of accepting it, so twice that leaves room for a
 * slow network to open the socket without ever cutting off an attempt the
 * runtime would still have accepted.
 */
const HANDSHAKE_DEADLINE_MS = 20_000;

/**
 * On resume, how long a socket that has already missed its tick deadline gets
 * to deliver frames the frozen page has not processed yet, before the client
 * treats it as dead.
 */
const RESUME_GRACE_MS = 3_000;

// ---------------------------------------------------------------------------
// GatewayClient
// ---------------------------------------------------------------------------

/**
 * What this page declares itself to be on the gateway socket.
 *
 * `ui` -- because that is what it is. It said `backend` for historical reasons,
 * and `backend` is the mode the RUNTIME's own internal clients use (the
 * loopback client, the plugin HTTP bridge, the gateway tool), so a runtime
 * check for "is a person at this connection" read the Connections page as
 * automation and refused it the two calls only a person may make. Measured
 * against `runtime/src/gateway/server-methods/a2a.ts` while fixing the A2A
 * key binding.
 *
 * ONE CONSTANT FOR TWO USES, and it has to be. It goes into the connect frame
 * AND into the device-auth payload this page signs, and the runtime rebuilds
 * that payload from the mode in the frame it was just handed. Two literals that
 * drifted apart would fail every signature. Pinned against the runtime's
 * allow-list by `runtime/src/gateway/server-methods/a2a.person-mode-parity.test.ts`,
 * because the UI cannot import across the wire.
 *
 * Nothing else in the runtime branches on this for client id `player-one-control-ui`:
 * the two `backend`-specific server paths (backend self-pairing, the gateway
 * runtime session mutations) both also require client id `gateway-client`, and
 * the chat-UI predicate matches this page by ID rather than by mode.
 */
const CONTROL_UI_CLIENT_MODE = "ui";

export class GatewayClient {
  // -- readable state -------------------------------------------------------
  private _status: ConnectionStatus = "disconnected";
  private _error: string | null = null;
  private _snapshot: GatewaySnapshot | null = null;
  private _serverInfo: ServerInfo | null = null;
  private _policy: GatewayPolicy | null = null;
  private _features: { methods: string[]; events: string[]; capabilities?: string[] } | null = null;

  get status(): ConnectionStatus { return this._status; }
  get error(): string | null { return this._error; }
  get snapshot(): GatewaySnapshot | null { return this._snapshot; }
  get serverInfo(): ServerInfo | null { return this._serverInfo; }
  get features(): { methods: string[]; events: string[]; capabilities?: string[] } | null { return this._features; }

  /**
   * Token for runtime HTTP auth (chunked uploads, file/media streaming,
   * branding). Prefers this device's per-device token: the shared master token
   * is no longer handed to browsers (per-device-gateway-tokens.md), so
   * `config.token` is "" in production and only set for legacy/direct-mode dev.
   * The runtime's `checkAuth` accepts either the shared token (server-side
   * callers) or any non-revoked per-device operator token, so this resolves to
   * whichever the browser actually holds. Empty until the device is paired.
   */
  get token(): string {
    const deviceId = this.deviceIdentity?.deviceId;
    if (deviceId) {
      const deviceToken = loadDeviceToken(deviceId);
      if (deviceToken) return deviceToken;
    }
    return this.config?.token ?? "";
  }

  /**
   * The gateway's WebSocket address this page connects to, from memory. An
   * Arc app's own connection opens on the same address with its own
   * credential (components/apps/app-socket.ts), so it never reads the stored
   * config to find it. Empty until `connect()`.
   */
  get socketUrl(): string {
    return this.config?.url ?? "";
  }

  /**
   * HTTP base URL derived from the WebSocket URL — origin only.
   *
   * Player One auth returns the WS URL with a path (e.g. `wss://host/ws`) because
   * Traefik / Ingress route the WebSocket through `/ws` with a stripPrefix
   * middleware. Plugin HTTP routes (`/__avatars__`, `/__jobs__`, `/__files__`,
   * `/__branding__`, `/oauth/*`) are mounted at the origin root, NOT under
   * `/ws`. Stripping to the origin gives the correct base for all of them.
   */
  get httpBaseUrl(): string {
    const wsUrl = this.config?.url ?? "";
    if (!wsUrl) return "";
    try {
      const u = new URL(wsUrl);
      const protocol = u.protocol === "ws:" ? "http:" : u.protocol === "wss:" ? "https:" : u.protocol;
      return `${protocol}//${u.host}`;
    } catch {
      return wsUrl.replace(/^ws:\/\//i, "http://").replace(/^wss:\/\//i, "https://");
    }
  }

  /**
   * Append a stable HMAC signature to a workspace-file URL so it can be
   * used directly as a <video src> or <img src> without an Authorization header.
   *
   * The signature stays stable within a multi-day window so the browser can
   * cache media safely while shared caches remain disabled server-side.
   *
   * sig = HMAC-SHA256(deviceToken, "<expires>:<workspaceId>:<path>"), with the
   * URL's `preview` ahead of it when it has one (`signedFileLinkMessage`): a
   * link signed with `preview=pdf` serves the PowerPoint preview and only that,
   * so a caller that wants the deck itself signs a URL without it. The URL
   * carries deviceId so the runtime can look up this device's token to verify.
   */
  async signedUrl(directUrl: string): Promise<string> {
    // Sign with this device's per-device token -- the shared master token is no
    // longer in the browser. The runtime resolves the device token by deviceId.
    const identity = this.deviceIdentity;
    const secret = identity ? (loadDeviceToken(identity.deviceId) ?? "") : "";
    if (!identity || !secret) return directUrl;

    const u = new URL(directUrl);
    const workspaceId = u.searchParams.get("workspaceId") ?? "";
    const filePath = u.searchParams.get("path") ?? "";
    const preview = u.searchParams.get("preview");
    const now = Math.floor(Date.now() / 1000);
    const windowStart =
      Math.floor(now / SIGNED_URL_WINDOW_SECONDS) * SIGNED_URL_WINDOW_SECONDS;
    const expires = windowStart + SIGNED_URL_WINDOW_SECONDS * 2;
    const message = signedFileLinkMessage({ expires, workspaceId, path: filePath, preview });

    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", keyMaterial, new TextEncoder().encode(message));
    const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");

    u.searchParams.delete("token");
    u.searchParams.set("expires", String(expires));
    u.searchParams.set("deviceId", identity.deviceId);
    u.searchParams.set("sig", hex);
    return u.toString();
  }

  // -- internal state -------------------------------------------------------
  private ws: WebSocket | null = null;
  private config: GatewayConfig | null = null;
  private pending = new Map<string, PendingRequest>();
  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  private statusSubs = new Set<(status: ConnectionStatus, error?: string) => void>();
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  // Wall-clock time of the last sign of life (the hello, then each tick). The
  // dead-tick deadline is measured from it, so time spent suspended counts.
  private lastTickAt = 0;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private wasConnected = false;
  private resumeListenersInstalled = false;
  private lastSeq = new Map<string, number>();
  private connectNonce: string | null = null;
  private deviceIdentity: DeviceIdentity | null = null;
  private deviceIdentityPromise: Promise<DeviceIdentity> | null = null;
  private _silentRetry = false;
  // Monotonic token incremented on connect/disconnect/force-login so async
  // continuations (e.g. awaiting an in-flight auth refresh before bootstrap
  // fallback) never revive a connection that has already been torn down.
  private connectGeneration = 0;
  // Monotonic counter incremented whenever this device is revoked, so an
  // in-flight parallel auth refresh or periodic renewal can detect the revoke
  // and discard (and log out) the freshly minted session instead of restoring it.
  private _revokeEpoch = 0;
  private awaitBootstrapConfig: (() => Promise<GatewayConfig | null>) | null = null;
  // Credential degradation latches. On a rejected credential we advance to the
  // next one in priority order -- deviceToken -> bootstrapToken -- rather than
  // letting a stale device token block the bootstrap path. `_skipDevice` is
  // reset on `hello-ok` (so subsequent automatic reconnects use the freshly
  // issued device token instead of the spent bootstrap token) as well as on a
  // fresh connect() or forced login.
  private _skipDevice = false;
  private _lastAuthKind: "device" | "bootstrap" = "bootstrap";

  // -- lifecycle ------------------------------------------------------------

  connect(
    config: GatewayConfig,
    options?: { awaitBootstrapConfig?: () => Promise<GatewayConfig | null> },
  ): void {
    // Tear down any existing connection first
    this.connectGeneration += 1;
    this.awaitBootstrapConfig = options?.awaitBootstrapConfig ?? null;
    this._silentRetry = false;
    this._skipDevice = false;
    this.teardown();

    // Recover automatically when the tab is refocused / the network returns.
    this.installResumeListeners();

    this.config = config;
    this.wasConnected = false;
    this.reconnectAttempt = 0;
    this.setStatus("connecting");

    this.openSocket(config);
  }

  /** Monotonic counter bumped every time `forceLoginAfterRevoke()` runs. */
  get revokeEpoch(): number {
    return this._revokeEpoch;
  }

  /** Monotonic connection generation bumped on connect/disconnect/force-login. */
  get connectionGeneration(): number {
    return this.connectGeneration;
  }

  /**
   * Update the stored connection config in place (for example when a parallel
   * startup auth refresh returns a fresh bootstrapToken and session token).
   * Keeps an active connection untouched unless the gateway URL itself changed.
   * Refuses to adopt a config or reopen a socket after disconnect, revoke, or
   * any generation change since the originating `connect()`.
   */
  updateConfig(
    config: GatewayConfig,
    options?: { generation?: number; revokeEpoch?: number },
  ): void {
    if (
      !this.config ||
      this._status === "disconnected" ||
      this._status === "pairing-required"
    ) {
      return;
    }
    if (options?.generation !== undefined && this.connectGeneration !== options.generation) {
      return;
    }
    if (options?.revokeEpoch !== undefined && this._revokeEpoch !== options.revokeEpoch) {
      return;
    }
    const urlChanged = this.config.url !== config.url;
    this.config = config;
    if (urlChanged) {
      this.teardown();
      this.setStatus("connecting");
      this.openSocket(config);
    }
  }

  /**
   * Silently retry connection while staying in pairing-required state.
   * Only updates status if the outcome changes (connected, error, etc.).
   * Prevents the UI blink caused by cycling through connecting states.
   */
  retryPairing(): void {
    if (this._status !== "pairing-required" || !this.config) return;
    this._silentRetry = true;
    this.teardown();
    this.openSocket(this.config);
  }

  disconnect(): void {
    this.connectGeneration += 1;
    this.awaitBootstrapConfig = null;
    this.wasConnected = false; // prevent auto-reconnect
    this._silentRetry = false;
    this.teardown();
    this.setStatus("disconnected");
  }

  // -- request/response -----------------------------------------------------

  /** `timeoutMs`: for a request known to take longer than the usual limit. */
  request(
    method: string,
    params: Record<string, unknown> = {},
    { timeoutMs = REQUEST_TIMEOUT_MS }: { timeoutMs?: number } = {},
  ): Promise<ResponseFrame> {
    return new Promise((resolve, reject) => {
      if (this._status !== "connected" || !this.ws) {
        reject(new GatewayRequestError("Not connected", "not_connected"));
        return;
      }

      const id = crypto.randomUUID();
      const t0 = Date.now();
      const ws = this.ws;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Surface diagnostic state so operators can tell WHY a request timed
        // out (stuck socket, half-open TCP, event-loop block, etc.). The
        // 'Checking runtime' UI stall was very hard to trace without this.
        console.error("[gw.request] timed out", {
          method,
          id,
          durationMs: Date.now() - t0,
          readyState: ws?.readyState,
          bufferedAmount: ws?.bufferedAmount,
          pendingCount: this.pending.size,
          status: this._status,
        });
        reject(new GatewayRequestError(`Request ${method} timed out`, "timeout"));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      this.ws.send(JSON.stringify({ type: "req", id, method, params }));
    });
  }

  // -- event subscriptions --------------------------------------------------

  on(event: string, handler: (payload: unknown) => void): () => void {
    let set = this.eventSubs.get(event);
    if (!set) {
      set = new Set();
      this.eventSubs.set(event, set);
    }
    set.add(handler);
    return () => { set!.delete(handler); };
  }

  onStatus(handler: (status: ConnectionStatus, error?: string) => void): () => void {
    this.statusSubs.add(handler);
    return () => { this.statusSubs.delete(handler); };
  }

  // -- internal: socket management ------------------------------------------

  private openSocket(config: GatewayConfig): void {
    const ws = new WebSocket(config.url);
    this.ws = ws;
    this.armHandshakeDeadline(ws);

    // Pre-warm device identity while TCP/TLS and connect.challenge are in flight
    // so sendConnectRequest() signs immediately when the nonce arrives.
    if (!this.deviceIdentity && !this.deviceIdentityPromise) {
      this.deviceIdentityPromise = loadOrCreateDeviceIdentity().then(
        (id) => {
          this.deviceIdentity = id;
          return id;
        },
        (err) => {
          this.deviceIdentityPromise = null;
          throw err;
        },
      );
      this.deviceIdentityPromise.catch(() => {});
    }

    ws.onopen = () => {
      this.setStatus("challenge");
    };

    ws.onmessage = (ev) => {
      this.handleMessage(ev.data as string);
    };

    ws.onerror = () => {
      // onerror is always followed by onclose, so we handle there
    };

    ws.onclose = (ev) => {
      this.ws = null;
      this.clearTickTimer();
      this.clearHandshakeDeadline();
      // A response can never arrive on a closed socket. Release callers now so
      // durable UI outboxes can recover immediately instead of staying locked
      // behind the request timeout while a new runtime connection is opening.
      this.rejectPendingRequests("Connection closed");

      const reason = ev.reason ?? "";
      // The operator revoked this device: the runtime force-closes the live
      // socket ("device token revoked" / "device removed") and refuses
      // reconnects ("device revoked"). Do NOT reconnect -- the device is booted
      // out. Drop the identity + creds and go straight to the login screen so the
      // browser doesn't loop on "reconnecting" and can't silently slip back in.
      if (ev.code === 1008 && (/device\s+(revoked|removed)/i.test(reason) || /device token revoked/i.test(reason))) {
        this.forceLoginAfterRevoke();
        return;
      }

      // The runtime closes with WebSocket code 1008 (policy violation)
      // and reason "pairing required" when the device identity isn't
      // approved yet. Surface this as the dedicated PairingPrompt screen
      // rather than letting it fall through to the generic
      // "Connection closed unexpectedly" error path — which is what was
      // happening before this handler started reading the close event
      // and looked like the runtime was down to the operator.
      if (ev.code === 1008 && /pairing\s*required/i.test(reason)) {
        this.setStatus("pairing-required");
        return;
      }

      // No usable credential: the runtime rejects the connect with "token
      // missing" (empty/absent token) or "bootstrap token invalid/expired".
      // With the shared token retired there is nothing left to authenticate
      // with, so stop looping on reconnect and route to login instead of
      // spinning forever on the "Connection failed / Retrying" screen.
      if (ev.code === 1008 && /token[\s_]+(missing|invalid|expired)/i.test(reason)) {
        this.forceLoginNoCredential();
        return;
      }

      if (this._status === "connected" || this.wasConnected) {
        this.scheduleReconnect();
      } else if (this._status !== "disconnected" && this._status !== "error" && this._status !== "pairing-required") {
        this.setStatus("error", "Connection closed unexpectedly");
      }
    };
  }

  private handleMessage(raw: string): void {
    let frame: Frame;
    try {
      frame = JSON.parse(raw) as Frame;
    } catch {
      return;
    }

    // During handshake: handle challenge
    if (this._status === "challenge" && frame.type === "event") {
      const evt = frame as EventFrame;
      if (evt.event === "connect.challenge") {
        const payload = evt.payload as { nonce?: unknown } | undefined;
        const nonce = payload && typeof payload.nonce === "string" ? payload.nonce : null;
        if (!nonce || nonce.trim().length === 0) {
          this.setStatus("error", "Challenge missing nonce");
          this.ws?.close();
          return;
        }
        this.connectNonce = nonce.trim();
        void this.sendConnectRequest();
        return;
      }
    }

    // Response frames
    if (frame.type === "res") {
      const res = frame as ResponseFrame;

      // During handshake: this is the hello-ok (or error)
      if (this._status === "authenticating") {
        this.handleConnectResponse(res);
        return;
      }

      // Normal request/response matching
      const req = this.pending.get(res.id);
      if (req) {
        clearTimeout(req.timer);
        this.pending.delete(res.id);
        req.resolve(res);
      } else if (!res.ok && res.error) {
        // Late error frame for an already-resolved request (e.g. agent run
        // that was accepted with a runId but later failed during execution).
        // Surface it as a synthetic event so callers can react immediately.
        this.dispatchEvent("res:error", res);
      }
      return;
    }

    // Event frames (post-handshake)
    if (frame.type === "event") {
      const evt = frame as EventFrame;

      // Tick heartbeat
      if (evt.event === "tick") {
        this.resetTickTimer();
      }

      // Sequence tracking
      if (evt.seq != null) {
        const last = this.lastSeq.get(evt.event);
        if (last != null && evt.seq > last + 1) {
          this.dispatchEvent("seq-gap", { event: evt.event, expected: last + 1, got: evt.seq });
        }
        this.lastSeq.set(evt.event, evt.seq);
      }

      // Device pairing resolved while waiting
      if (evt.event === "device.pair.resolved" && this._status === "pairing-required") {
        if (this.config) {
          this.teardown();
          this.setStatus("connecting");
          this.openSocket(this.config);
        }
        return;
      }

      // The hello's snapshot holds the health the runtime had at connect, and a
      // tab can stay connected for hours. Keep it the newest health the runtime
      // has sent, before anyone hears the event: the agents monitor's full fetch
      // takes session counts and heartbeats from here, and reading the hello's
      // put every agent back to its connect-time numbers until the next health
      // broadcast, which can be five minutes away.
      if (evt.event === "health" && this._snapshot) {
        const health = evt.payload as Partial<HealthSnapshot> | null;
        if (health && typeof health === "object" && Array.isArray(health.agents)) {
          this._snapshot = { ...this._snapshot, health: health as HealthSnapshot };
        }
      }

      this.dispatchEvent(evt.event, evt.payload);
    }
  }

  private async sendConnectRequest(): Promise<void> {
    const ws = this.ws;
    if (!ws || !this.config || !this.connectNonce) return;

    this.setStatus("authenticating");

    // Build & sign the auth payload. The stored identity in localStorage can
    // be corrupted (bad keypair, old format, base64 mismatch) — if signing
    // throws we wipe it and regenerate a fresh keypair in-place, then retry
    // once. Avoids the "stuck on Browser setup problem" loop where the
    // user has to manually clear site data.
    let identity = this.deviceIdentity;
    let signature: string;
    const scopes = [
      "operator.admin",
      "operator.read",
      "operator.write",
      "operator.approvals",
      "operator.pairing",
    ];
    const signedAtMs = Date.now();
    let signingAttempt = 0;
    let payload: string;
    // The single credential we present this connect, in priority order:
    //   1. a stored per-device token (already paired),
    //   2. the bootstrap token from Player One login/refresh (first pairing).
    // The shared master runtime token is no longer handed to browsers, so there
    // is NO shared fallback. We send exactly ONE field and sign the payload with
    // that same value: the runtime reconstructs the signature from
    // `auth.token ?? auth.deviceToken ?? auth.bootstrapToken`.
    let authField: { token?: string; deviceToken?: string; bootstrapToken?: string } = {};

    while (true) {
      signingAttempt += 1;
      try {
        if (!identity) {
          identity = await (this.deviceIdentityPromise ?? loadOrCreateDeviceIdentity());
          if (this.ws !== ws || !this.config || !this.connectNonce) return;
        }
        const deviceToken = this._skipDevice ? null : loadDeviceToken(identity.deviceId);
        let signingToken: string | null;
        if (deviceToken) {
          authField = { deviceToken };
          signingToken = deviceToken;
          this._lastAuthKind = "device";
        } else {
          // First pairing (or device token cleared): present the bootstrap token.
          const bootstrap = this.config.bootstrapToken ?? "";
          authField = { bootstrapToken: bootstrap };
          signingToken = bootstrap || null;
          this._lastAuthKind = "bootstrap";
        }
        payload = buildDeviceAuthPayload({
          deviceId: identity.deviceId,
          clientId: "player-one-control-ui",
          // SIGNED, so it has to be the same literal the connect frame below
          // sends: the runtime rebuilds this payload from the mode it was just
          // handed and verifies the signature against that. The two move
          // together or every browser fails to sign in.
          clientMode: CONTROL_UI_CLIENT_MODE,
          role: "operator",
          scopes,
          signedAtMs,
          token: signingToken,
          nonce: this.connectNonce,
        });
        signature = await signDevicePayload(identity.privateKey, payload);
        if (this.ws !== ws) return;
        this.deviceIdentity = identity;
        break;
      } catch (err) {
        if (this.ws !== ws) return;
        if (signingAttempt >= 2) {
          this.setStatus(
            "error",
            `Device identity error: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
        // First failure — wipe corrupted state and try once more with a
        // freshly generated keypair.
        try {
          localStorage.removeItem("agency-device-identity-v1");
          for (let i = localStorage.length - 1; i >= 0; i -= 1) {
            const key = localStorage.key(i);
            if (key && key.startsWith("agency-device-token-")) {
              localStorage.removeItem(key);
            }
          }
        } catch { /* localStorage unavailable */ }
        identity = null;
        this.deviceIdentity = null;
        this.deviceIdentityPromise = null;
        // loop back, will mint a fresh identity above
      }
    }

    const params: Record<string, unknown> = {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: "player-one-control-ui",
        displayName: describeClientName(),
        version: "0.1.0",
        platform: "web",
        mode: CONTROL_UI_CLIENT_MODE,
      },
      role: "operator",
      scopes,
      caps: ["tool-events"],
      commands: [],
      permissions: {},
      auth: authField,
      device: {
        id: identity!.deviceId,
        publicKey: identity!.publicKey,
        signature,
        signedAt: signedAtMs,
        nonce: this.connectNonce,
      },
      locale: "en-GB",
      userAgent: "agency-ui/0.1.0",
    };

    const id = crypto.randomUUID();
    this.ws?.send(JSON.stringify({ type: "req", id, method: "connect", params }));
  }

  /**
   * This device was revoked by an operator. Boot it fully: drop the device
   * identity (so a re-login mints a new, un-denylisted deviceId), all device
   * tokens, and the Player One auth session credentials (so the browser cannot silently
   * refresh() back in -- it MUST re-enter its password). Then hand off to the
   * login screen. Triggered both by a DEVICE_REVOKED connect response and by a
   * "device revoked/removed" socket close (the runtime's immediate force-close).
   */
  private forceLoginAfterRevoke(): void {
    this.connectGeneration += 1;
    this._revokeEpoch += 1;
    this.awaitBootstrapConfig = null;
    this.config = null;
    // Someone may have signed in here since, as a new device, while this page was still on the removed one.
    const storedNow = storedDeviceId();
    const signedInSince = storedNow !== null && this.deviceIdentity !== null && storedNow !== this.deviceIdentity.deviceId;
    // What was typed into cards on this page was typed on the removed device.
    forgetAllTyping();
    clearAllDeviceTokens();
    clearDeviceIdentity();
    try {
      const cfg = loadConfig();
      saveConfig({
        ...cfg,
        url: "",
        token: "",
        bootstrapToken: "",
        sidecarToken: "",
        // As a person's own sign-out leaves it, so the browser's other windows forget what was typed into cards too
        // (isSignedOut). Never what the next person typed.
        ...(signedInSince ? {} : { sidecarUrl: "" }),
        sidecarIssuedAtMs: undefined,
        sidecarExpiresAtMs: undefined,
      });
    } catch {
      /* ignore storage errors */
    }
    this.deviceIdentity = null;
    this.deviceIdentityPromise = null;
    this._skipDevice = false;
    this.teardown();
    this.setStatus("pairing-required");
  }

  /**
   * The browser has no usable credential left and cannot reconnect: either the
   * Player One auth session was wiped by a restart (the user's "session has expired"),
   * or the bootstrap token expired with no valid device token to fall back on
   * (the shared runtime token is retired, so there is no last resort). Stop the
   * reconnect/auto-retry loop and route to login.
   *
   * Unlike a revoke, the device was NOT booted out -- it may still be paired
   * server-side -- so we KEEP the device identity keypair (`agency-device-identity-v1`)
   * so re-login reuses the existing pairing rather than orphaning it, while
   * clearing the stored device token (`player-one-device-auth`), which the
   * runtime rotates when ending a platform session. Otherwise the post-login
   * handshake would present that stale device token ahead of the fresh
   * bootstrap token and fail once with `device_token_mismatch`.
   * Clearing the runtime and Player One auth credentials flips isConfigured() to false, which is
   * what moves SetupGate off the retrying ConnectingScreen and onto SetupForm.
   */
  private forceLoginNoCredential(): void {
    this.connectGeneration += 1;
    this.awaitBootstrapConfig = null;
    clearAllDeviceTokens();
    try {
      const cfg = loadConfig();
      saveConfig({ ...cfg, token: "", bootstrapToken: "", sidecarToken: "" });
    } catch {
      /* ignore storage errors */
    }
    this._skipDevice = false;
    this.teardown();
    this.setStatus("error", "Your session has expired. Please sign in again.");
  }

  private handleConnectResponse(res: ResponseFrame): void {
    // The runtime answered, whatever the answer: the attempt is no longer
    // hanging. A NOT_PAIRED answer keeps this socket open on purpose, waiting
    // for the operator's approval, so the deadline must not outlive it.
    this.clearHandshakeDeadline();
    if (res.ok && res.payload) {
      const hello = res.payload as HelloPayload;
      this._serverInfo = hello.server;
      this._snapshot = hello.snapshot;
      this._policy = hello.policy;
      this._features = hello.features ?? null;
      this.wasConnected = true;
      this.awaitBootstrapConfig = null;
      this._skipDevice = false;
      this.reconnectAttempt = 0;
      this.lastSeq.clear();

      // Store device token if provided
      if (hello.auth?.deviceToken && this.deviceIdentity) {
        saveDeviceTokenStore({
          deviceId: this.deviceIdentity.deviceId,
          token: hello.auth.deviceToken,
          role: "operator",
          scopes: hello.auth?.scopes ?? [],
        });
      }

      this.setStatus("connected");
      // The hello is the first sign of life the dead-tick deadline counts from.
      this.resetTickTimer();
    } else if (res.error) {
      // Operator revoked this browser: the runtime denylists the deviceId so it
      // cannot silently re-pair. Do NOT degrade or retry -- drop the device
      // identity (so a re-login mints a fresh, un-denylisted deviceId) and all
      // device tokens, then hand off to the login screen. Without clearing the
      // identity this would loop (same deviceId -> revoked -> login -> revoked).
      if (res.error.details?.code === "DEVICE_REVOKED") {
        this.forceLoginAfterRevoke();
        return;
      }

      // Clear device token on auth failure so we don't keep sending a bad one
      if (this.deviceIdentity) {
        clearDeviceTokenStore(this.deviceIdentity.deviceId);
      }

      // Credential degradation: a rejected device token advances to the bootstrap
      // token (re-pair) rather than dead-ending. There is no shared fallback any
      // more. NOT_PAIRED is a pairing decision, not a credential rejection, so it
      // is handled below.
      if (res.error.code !== "NOT_PAIRED" && this.config) {
        if (this._lastAuthKind === "device" && !this._skipDevice) {
          // Stale/invalid device token (cleared just above). Retry falls through
          // to the bootstrap token. If a parallel startup auth refresh is still
          // minting a fresh bootstrapToken, wait for it instead of retrying
          // with the previous load's already-spent token.
          this._skipDevice = true;
          this.teardown();
          this.setStatus("connecting");
          const pendingBootstrap = this.awaitBootstrapConfig;
          this.awaitBootstrapConfig = null;
          if (pendingBootstrap) {
            const gen = this.connectGeneration;
            void pendingBootstrap()
              .then((freshConfig) => {
                if (this.connectGeneration !== gen) return;
                if (!freshConfig) return;
                this.config = freshConfig;
                this.openSocket(freshConfig);
              })
              .catch(() => {
                if (this.connectGeneration !== gen || !this.config) return;
                this.openSocket(this.config);
              });
          } else {
            this.openSocket(this.config);
          }
          return;
        }
      }

      if (res.error.code === "NOT_PAIRED") {
        this.setStatus("pairing-required");
        return;
      }

      // The device token (if any) was already cleared/degraded above, so the
      // credential in play here is the bootstrap token (last resort -- the
      // shared token is retired). A non-pairing rejection of it means it was
      // refused: expired, or the Player One auth session was wiped. There is nothing
      // left to try, so route to login rather than spin in the error/auto-retry
      // loop. A schema-level "invalid connect params" is transient, not a
      // credential failure, so let that one keep retrying.
      const raw = res.error.message ?? "";
      if (this._lastAuthKind === "bootstrap" && !raw.startsWith("invalid connect params")) {
        this.forceLoginNoCredential();
        return;
      }

      // Simplify raw schema validation errors for the UI
      const friendly = raw.startsWith("invalid connect params")
        ? "Connection rejected -- reconnecting"
        : raw;
      this.setStatus("error", friendly);
    } else {
      this.setStatus("error", "Unknown connect error");
    }
  }

  // -- tick monitoring ------------------------------------------------------

  /** Arm the dead-tick deadline `timeoutMs` from now (default: the full window). */
  private startTickTimer(timeoutMs?: number): void {
    this.clearTickTimer();
    if (!this._policy) return;
    const timeout = timeoutMs ?? this._policy.tickIntervalMs * 2;
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      // No tick received in time -- connection is dead
      console.warn("[gw.tick] no tick within timeout; abandoning socket", {
        timeoutMs: timeout,
        sinceLastTickMs: Date.now() - this.lastTickAt,
        readyState: this.ws?.readyState,
        pendingCount: this.pending.size,
        status: this._status,
      });
      if (this.ws) {
        this.abandonSocket("Connection lost");
      }
    }, timeout);
  }

  /** A sign of life arrived: restart the full window from now. */
  private resetTickTimer(): void {
    this.lastTickAt = Date.now();
    this.startTickTimer();
  }

  private clearTickTimer(): void {
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
  }

  // -- handshake deadline ---------------------------------------------------

  private armHandshakeDeadline(ws: WebSocket): void {
    this.clearHandshakeDeadline();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.ws !== ws) return;
      console.warn("[gw.handshake] no answer to the connect within the deadline; abandoning socket", {
        deadlineMs: HANDSHAKE_DEADLINE_MS,
        readyState: ws.readyState,
        status: this._status,
      });
      this.abandonSocket("The runtime did not answer in time");
    }, HANDSHAKE_DEADLINE_MS);
  }

  private clearHandshakeDeadline(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  /**
   * Give up on the current socket now, without waiting for its close event.
   *
   * `ws.close()` alone is not enough on a dead link: it starts a closing
   * handshake nobody will answer, and the browser holds the socket in CLOSING
   * until its own closing timeout runs out, which can take a minute, before
   * `onclose` fires. All that time the client still reported "connected" and
   * sent requests into a socket that drops them. So detach the socket first,
   * then take the same route its close event would have taken.
   */
  private abandonSocket(error: string): void {
    const ws = this.ws;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState < WebSocket.CLOSING) {
        try {
          ws.close();
        } catch {
          /* already failing; nothing to release */
        }
      }
      this.ws = null;
    }
    this.clearTickTimer();
    this.clearHandshakeDeadline();
    this.rejectPendingRequests("Connection closed");

    if (this.wasConnected) {
      this.scheduleReconnect();
    } else if (this._status !== "disconnected" && this._status !== "error" && this._status !== "pairing-required") {
      // First connect: surface it, and ConnectionManager retries from "error".
      this.setStatus("error", error);
    }
  }

  // -- auto-reconnect -------------------------------------------------------

  private scheduleReconnect(): void {
    if (!this.config || !this.wasConnected) return;

    this.setStatus("reconnecting");
    const delay = backoffDelay(this.reconnectAttempt);
    this.reconnectAttempt++;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.config && this._status === "reconnecting") {
        this.setStatus("connecting");
        this.openSocket(this.config);
      }
    }, delay);
  }

  // -- resume / liveness on tab refocus ------------------------------------
  //
  // Backgrounded tabs get their timers (the dead-tick deadline, the reconnect
  // backoff, and in-flight request timeouts) heavily throttled by the
  // browser, and a laptop that sleeps or changes network usually leaves the
  // socket "half-open" — TCP dead, but no close event fires. The result is
  // that on returning to the tab the client still believes it is connected on
  // a dead socket: useChatSync fires a re-fetch, request() sends on the dead
  // socket, nothing answers, and the UI is stuck until a throttled timer
  // finally fires. We listen for the tab becoming visible / the network
  // returning / the window regaining focus and, if the socket isn't
  // verifiably alive, reconnect immediately (resetting backoff) instead of
  // waiting those throttled timers out.
  private installResumeListeners(): void {
    if (this.resumeListenersInstalled) return;
    if (typeof window === "undefined" || typeof document === "undefined") return;
    this.resumeListenersInstalled = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.handleResume();
    });
    window.addEventListener("online", this.handleResume);
    window.addEventListener("focus", this.handleResume);
  }

  private handleResume = (): void => {
    // Only act on a session we should be keeping alive. `wasConnected` is
    // false before the first successful handshake and after an intentional
    // disconnect(), so initial-connect and deliberate-disconnect flows are
    // left untouched.
    if (!this.config || !this.wasConnected) return;

    // A connect/handshake is already in flight — let it run.
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) return;

    // Socket not open (null / closing / closed), or we're sitting in a
    // throttled reconnect backoff: reconnect now rather than waiting it out.
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.forceReconnectNow();
      return;
    }

    // Still handshaking on an open socket: the handshake deadline covers it.
    if (this._status !== "connected" || !this._policy) return;

    // Socket says OPEN but may be half-open after sleep. Measure the dead-tick
    // deadline from the last tick actually received, not from now: re-anchoring
    // to now forgave all the time spent suspended, so a phone resuming a PWA on
    // a dead socket looked connected, and answered nothing, for up to another
    // two tick intervals (about a minute), with no reload button to reach for.
    // A socket already past the deadline gets a short grace for ticks the
    // frozen page has not processed yet; a live one delivers them at once and
    // resets the timer, a dead one is abandoned and reconnected.
    const deadlineWindow = this._policy.tickIntervalMs * 2;
    const remaining = this.lastTickAt + deadlineWindow - Date.now();
    this.startTickTimer(Math.max(remaining, RESUME_GRACE_MS));
  };

  private forceReconnectNow(): void {
    if (!this.config || !this.wasConnected) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Snappy reconnect on resume — don't inherit a long accumulated backoff.
    this.reconnectAttempt = 0;
    this.teardown();
    this.setStatus("connecting");
    this.openSocket(this.config);
  }

  // -- teardown -------------------------------------------------------------

  private rejectPendingRequests(message: string): void {
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new GatewayRequestError(message, "connection_lost"));
      this.pending.delete(id);
    }
  }

  private teardown(): void {
    // Cancel reconnect
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.clearTickTimer();
    this.clearHandshakeDeadline();

    // Close socket
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      if (this.ws.readyState < WebSocket.CLOSING) {
        this.ws.close();
      }
      this.ws = null;
    }

    // Reject all pending requests
    this.rejectPendingRequests("Disconnected");

    this._snapshot = null;
    this._serverInfo = null;
    this._policy = null;
    this._features = null;
    this._error = null;
    this.connectNonce = null;
  }

  // -- status + event dispatch ----------------------------------------------

  private setStatus(status: ConnectionStatus, error?: string): void {
    // During a silent pairing retry, suppress intermediate handshake states
    // so the UI stays on the pairing screen without blinking.
    if (this._silentRetry) {
      if (status === "connecting" || status === "challenge" || status === "authenticating") {
        this._status = status;
        this._error = error ?? null;
        return; // don't notify subscribers
      }
      // Definitive outcome reached -- end silent mode
      this._silentRetry = false;
    }

    this._status = status;
    this._error = error ?? null;
    for (const handler of this.statusSubs) {
      try { handler(status, error); } catch { /* subscriber error */ }
    }
  }

  private dispatchEvent(event: string, payload: unknown): void {
    const handlers = this.eventSubs.get(event);
    if (!handlers) return;
    for (const handler of handlers) {
      try { handler(payload); } catch { /* subscriber error */ }
    }
  }
}
