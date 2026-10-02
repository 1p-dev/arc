import { createHash, createHmac, randomBytes } from "node:crypto";
import WebSocket from "ws";
import { ROUTING_SURFACE_HEADER, isWireHeaderName } from "../canon/wire-headers.js";
/**
 * The runtime's end of the shared voice-bot tunnel.
 *
 * One outbound WebSocket to the voice-bot, authenticated by a runtime id
 * derived from the runtime token. The voice-bot drives calls over it: `llm.*`
 * requests are proxied to this runtime's own OpenAI-compatible endpoint and
 * streamed back, and `control.*` requests start, acknowledge, end and configure
 * calls through the same registry the `voice.*` RPCs use.
 */
import { textFromUnknown } from "../shared/unknown-text.js";
import { setAgentVoiceConfig } from "./config.js";
import { resolveVoiceCredentials } from "./credentials.js";
import { appendRealtimeVoiceTranscript } from "./realtime-transcript.js";
import {
  acknowledgeVoiceSessionPreparation,
  armVoiceSessionPreparationLease,
  endVoiceSession,
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  startVoiceSession,
} from "./sessions.js";

type Logger = {
  info: (msg: string, ...args: any[]) => void;
  warn: (msg: string, ...args: any[]) => void;
  error: (msg: string, ...args: any[]) => void;
};

type TunnelRequest = {
  type: "request";
  id: string;
  method: string;
  headers?: Record<string, string>;
  body?: any;
};

const MAX_RECONNECT_DELAY = 30_000;
export const VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK = "preparation-ack-v1";
/**
 * What this runtime announces on its tunnel: it signs each call start itself
 * (`signStart`), so the voice-bot starts calls for this gateway on that
 * signature rather than the shared `VOICE_AUTH_SECRET` token. A voice-bot that
 * predates the check ignores the field.
 */
export const VOICE_TUNNEL_CAPABILITY_START_PROOF = "start-proof-v1";

// Shared with the voice-bot (services/voice-bot/src/voice_bot/auth.py); the
// test vector in tunnel.test.ts and tests/test_voice_auth.py pins both sides.
const VOICE_BOT_CREDENTIAL_LABEL = "easy-voice-bot-credential-v1";
const VOICE_START_PROOF_LABEL = "easy-voice-start-v1";

export function deriveGatewayId(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/**
 * The key this runtime and the voice-bot both derive from the runtime token
 * the tunnel authenticates with. It signs this runtime's call starts; it
 * cannot be turned back into the token.
 */
export function deriveVoiceBotCredential(token: string): string {
  return createHmac("sha256", token).update(VOICE_BOT_CREDENTIAL_LABEL).digest("hex");
}

/** A call start signed with the credential, over the gateway, the agent, the chat and the expiry. */
export function signVoiceStart(
  credential: string,
  start: { gatewayId: string; agentId: string; sessionKey: string; expires: number },
): string {
  return createHmac("sha256", credential)
    .update(
      [VOICE_START_PROOF_LABEL, start.gatewayId, start.agentId, start.sessionKey, String(start.expires)].join("\n"),
    )
    .digest("hex");
}

export class VoiceTunnelClient {
  private ws: WebSocket | null = null;
  private readonly voiceBotUrl: string;
  private readonly gatewayId: string;
  private readonly gatewayToken: string;
  private readonly gatewayPort: number;
  private readonly stateDir: string;
  private readonly logger: Logger;
  private reconnectDelay = 1000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private voiceBotVersion: string | null = null;
  private readonly capabilities = new Set<string>();
  private authenticated = false;

  constructor(opts: {
    voiceBotUrl: string;
    gatewayToken: string;
    gatewayPort?: number;
    stateDir: string;
    logger: Logger;
  }) {
    this.voiceBotUrl = opts.voiceBotUrl.replace(/\/+$/, "");
    this.gatewayToken = opts.gatewayToken;
    this.gatewayId = deriveGatewayId(opts.gatewayToken);
    // Runtime sets EASY_GATEWAY_PORT at startup so the plugin can target
    // its parent's HTTP listener (default 18789, but the macOS menubar app
    // assigns a different port per profile).
    const envPort = Number.parseInt(process.env.EASY_GATEWAY_PORT ?? "", 10);
    this.gatewayPort = opts.gatewayPort ?? (Number.isFinite(envPort) && envPort > 0 ? envPort : 18789);
    this.stateDir = opts.stateDir;
    this.logger = opts.logger;
  }

  connect(): void {
    if (this.destroyed) {
      return;
    }
    this.authenticated = false;
    this.capabilities.clear();

    const url = this.voiceBotUrl.endsWith("/tunnel") ? this.voiceBotUrl : `${this.voiceBotUrl}/tunnel`;

    this.logger.info(`[voice-tunnel] connecting to ${url} (gatewayId=${this.gatewayId})`);

    try {
      this.ws = new WebSocket(url);
    } catch (err) {
      this.logger.warn(`[voice-tunnel] connection failed: ${textFromUnknown(err)}`);
      this.scheduleReconnect();
      return;
    }

    this.ws.on("open", () => {
      this.logger.info("[voice-tunnel] connected, sending auth");
      this.ws!.send(
        JSON.stringify({
          type: "auth",
          gatewayId: this.gatewayId,
          token: this.gatewayToken,
          capabilities: [VOICE_TUNNEL_CAPABILITY_START_PROOF],
        }),
      );
    });

    this.ws.on("message", (data: Buffer | string) => {
      const raw = typeof data === "string" ? data : data.toString("utf8");
      this.onMessage(raw);
    });

    this.ws.on("close", (code: number, reason: Buffer) => {
      this.logger.info(`[voice-tunnel] disconnected: code=${code} reason=${textFromUnknown(reason)}`);
      this.authenticated = false;
      this.capabilities.clear();
      this.ws = null;
      this.scheduleReconnect();
    });

    this.ws.on("error", (err: Error) => {
      this.logger.warn(`[voice-tunnel] error: ${err.message}`);
    });
  }

  disconnect(): void {
    this.destroyed = true;
    this.authenticated = false;
    this.capabilities.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, "shutdown");
      this.ws = null;
    }
  }

  getGatewayId(): string {
    return this.gatewayId;
  }

  /** This gateway's own token for one call start (`voiceTokenV2` on the voice-bot's `/start`). */
  signStart(start: { agentId: string; sessionKey: string; expires: number }): string {
    return signVoiceStart(deriveVoiceBotCredential(this.gatewayToken), { gatewayId: this.gatewayId, ...start });
  }

  supportsCapability(capability: string): boolean {
    return this.authenticated && this.ws?.readyState === WebSocket.OPEN && this.capabilities.has(capability);
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  status(): {
    configured: boolean;
    connected: boolean;
    gatewayId: string;
    voiceBotUrl: string;
    voiceBotVersion: string | null;
  } {
    return {
      configured: true,
      connected: this.isConnected(),
      gatewayId: this.gatewayId,
      voiceBotUrl: this.voiceBotUrl,
      voiceBotVersion: this.voiceBotVersion,
    };
  }

  /**
   * Send a health ping through the tunnel and wait for the voice-bot to echo it back.
   * Returns round-trip time in ms, or throws on timeout/disconnect.
   */
  async ping(timeoutMs = 5000): Promise<number> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("tunnel not connected");
    }
    // Correlation id for the echo; crypto randomness keeps the
    // weak-randomness ratchet (temp-path-guard) clean now the voice stack
    // lives in the runtime tree.
    const id = `ping-${randomBytes(6).toString("hex")}`;
    const t0 = performance.now();

    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("tunnel ping timed out"));
      }, timeoutMs);

      const handler = (data: Buffer | string) => {
        try {
          const msg = JSON.parse(typeof data === "string" ? data : data.toString("utf8"));
          if (msg.type === "response" && msg.id === id) {
            cleanup();
            resolve(Math.round(performance.now() - t0));
          }
        } catch {
          /* ignore non-JSON */
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        this.ws?.off("message", handler);
      };

      this.ws!.on("message", handler);
      this.ws!.send(JSON.stringify({ type: "request", id, method: "health.ping", body: {} }));
    });
  }

  // ---------- Internal ----------

  private scheduleReconnect(): void {
    if (this.destroyed) {
      return;
    }
    this.logger.info(`[voice-tunnel] reconnecting in ${this.reconnectDelay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY);
  }

  private onMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === "auth_ok") {
      if (msg.version) {
        this.voiceBotVersion = msg.version;
      }
      this.capabilities.clear();
      if (Array.isArray(msg.capabilities)) {
        for (const capability of msg.capabilities) {
          if (typeof capability === "string" && capability.trim()) {
            this.capabilities.add(capability.trim());
          }
        }
      }
      this.authenticated = true;
      // Back off from the first retry again only once the voice-bot accepted
      // us: a socket that opens and is then refused keeps backing off.
      this.reconnectDelay = 1000;
      this.logger.info(
        `[voice-tunnel] authenticated as ${msg.gatewayId} (voice-bot v${this.voiceBotVersion ?? "unknown"})`,
      );
      return;
    }

    if (msg.type === "ping") {
      this.send({ type: "pong" });
      return;
    }

    if (msg.type === "request") {
      void this.handleRequest(msg as TunnelRequest);
      return;
    }
  }

  private async handleRequest(msg: TunnelRequest): Promise<void> {
    const { id, method, headers, body } = msg;
    try {
      if (method.startsWith("llm.")) {
        await this.proxyLLMRequest(id, headers ?? {}, body);
      } else if (method.startsWith("control.")) {
        await this.handleControlRequest(id, method, body);
      } else {
        this.sendResponse(id, 400, { error: `unknown method: ${method}` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`[voice-tunnel] request ${method} failed: ${message}`);
      this.sendResponse(id, 500, { error: message });
    }
  }

  /**
   * Proxy an LLM request to the local Easy runtime and stream SSE chunks back.
   */
  private async proxyLLMRequest(
    correlationId: string,
    reqHeaders: Record<string, string>,
    reqBody: any,
  ): Promise<void> {
    const url = `http://127.0.0.1:${this.gatewayPort}/v1/chat/completions`;
    const isStreaming = reqBody?.stream === true;

    // Forward the caller's Easy wire headers, in BOTH spellings. The shared
    // voice-bot serves a whole cluster at once, so one process talks to old and
    // new gateways and sends both twins of every header; a filter keyed on the
    // legacy prefix alone would silently drop the Easy half.
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(reqHeaders)) {
      if (isWireHeaderName(k)) {
        headers[k] = v;
      }
    }
    // Ours last, so a tunnel peer cannot override the surface or the auth by
    // sending a header of the same name.
    headers["Content-Type"] = "application/json";
    headers.Authorization = `Bearer ${this.gatewayToken}`;
    // Model Router: voice-tunnel requests are live calls -- route them via
    // the "voice" surface (latency-sensitive chains, post-call revert).
    headers[ROUTING_SURFACE_HEADER] = "voice";

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(reqBody),
    });

    if (!response.ok || !isStreaming) {
      const text = await response.text();
      this.sendResponse(correlationId, response.status, text);
      return;
    }

    // Stream SSE chunks back through the tunnel.
    const reader = response.body?.getReader();
    if (!reader) {
      this.sendResponse(correlationId, 500, { error: "no response body" });
      return;
    }

    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const chunk = decoder.decode(value, { stream: true });
        this.send({ type: "stream_chunk", id: correlationId, data: chunk });
      }
    } catch (err) {
      this.logger.warn(`[voice-tunnel] stream read error: ${textFromUnknown(err)}`);
    } finally {
      reader.releaseLock();
      this.send({ type: "stream_end", id: correlationId });
    }
  }

  /**
   * Handle a control request (start/end/update-config) by dispatching to
   * the existing voice session functions.
   */
  private async handleControlRequest(correlationId: string, method: string, body: any): Promise<void> {
    const action = method.replace("control.", "");

    if (action === "start") {
      // Same call-start bookkeeping as the voice.session.start RPC: a start
      // against a registered sessionKey is a reconnect, not a new call.
      const preexistingCall = body?.sessionKey ? getVoiceSession({ sessionKey: body.sessionKey }) : undefined;
      // Resolve the selected providers before mutating the live-call registry.
      // Otherwise an invalid direct/control start leaves voice mode stuck on
      // even though the voice-bot never received a usable session.
      const runtime = await resolveVoiceCredentials({
        stateDir: this.stateDir,
        sttProvider: body?.sttProvider ?? body?.stt_provider ?? preexistingCall?.sttProvider,
        ttsProvider: body?.ttsProvider ?? body?.tts_provider ?? preexistingCall?.ttsProvider,
        sttCredentialId: body?.sttCredentialId ?? body?.stt_credential_id ?? preexistingCall?.sttCredentialId,
        ttsCredentialId: body?.ttsCredentialId ?? body?.tts_credential_id ?? preexistingCall?.ttsCredentialId,
      });
      const supportsPreparationAck = this.supportsCapability(VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK);
      const session = startVoiceSession({
        ...body,
        instanceIdRequired: supportsPreparationAck,
        sttCredentialId: runtime.sttCredentialId,
        ttsCredentialId: runtime.ttsCredentialId,
      });
      if (!preexistingCall) {
        try {
          await primeVoiceCall(session);
        } catch (error) {
          endVoiceSession({
            sessionKey: session.sessionKey,
            callId: session.callId,
            instanceId: session.instanceId,
          });
          throw error;
        }
        if (supportsPreparationAck) {
          armVoiceSessionPreparationLease(session);
        }
      }
      this.sendResponse(correlationId, 200, {
        ok: true,
        session,
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
        runtime,
      });
      return;
    }

    if (action === "ack") {
      const session = acknowledgeVoiceSessionPreparation({
        sessionKey: body?.sessionKey,
        callId: body?.callId,
        instanceId: body?.instanceId ?? body?.instance_id,
      });
      if (!session) {
        this.sendResponse(correlationId, 404, { error: "voice_session_not_found" });
        return;
      }
      this.sendResponse(correlationId, 200, {
        ok: true,
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
      });
      return;
    }

    if (action === "end") {
      const session = endVoiceSession({
        sessionKey: body?.sessionKey,
        callId: body?.callId,
        instanceId: body?.instanceId ?? body?.instance_id,
      });
      if (!session) {
        this.sendResponse(correlationId, 404, { error: "voice_session_not_found" });
        return;
      }
      recordVoiceCallEnded(session);
      this.sendResponse(correlationId, 200, { ok: true, session });
      return;
    }

    if (action === "transcript") {
      // A fast-voice call's finished line: the only way its words reach the
      // chat, since OpenAI Realtime answered instead of the agent.
      const result = appendRealtimeVoiceTranscript({
        sessionKey: body?.sessionKey,
        callId: body?.callId,
        instanceId: body?.instanceId ?? body?.instance_id,
        role: body?.role,
        text: body?.text,
        seq: body?.seq,
        at: body?.at,
      });
      if (result.status === "refused") {
        this.sendResponse(correlationId, result.reason === "write_failed" ? 500 : 409, {
          error: result.reason,
          message: result.detail,
        });
        return;
      }
      this.sendResponse(correlationId, 200, { ok: true, status: result.status });
      return;
    }

    if (action === "update-config") {
      const agentId = body?.agentId ?? "main";
      const patch = { ...body };
      delete patch.agentId;
      setAgentVoiceConfig(agentId, patch, this.stateDir);
      this.sendResponse(correlationId, 200, { ok: true });
      return;
    }

    this.sendResponse(correlationId, 400, { error: `unknown control action: ${action}` });
  }

  private sendResponse(correlationId: string, status: number, body: any): void {
    this.send({
      type: "response",
      id: correlationId,
      status,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  private send(msg: any): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
