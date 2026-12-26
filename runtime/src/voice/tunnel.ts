import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { VOICE_TUNNEL_CAPABILITY_VOICE_RESUME } from "../canon/voice-speech-models.js";
import { ROUTING_SURFACE_HEADER, VOICE_TUNNEL_REQUEST_HEADER, pickWireHeaders } from "../canon/wire-headers.js";
/**
 * The runtime's end of the shared voice-bot tunnel.
 *
 * One outbound WebSocket to the voice-bot, authenticated by a credential
 * derived from the runtime token and the gateway id derived from that
 * (`gateway-identity.ts`); the token itself never leaves this runtime. The
 * voice-bot drives calls over it: `llm.*`
 * requests are proxied to this runtime's own OpenAI-compatible endpoint and
 * streamed back, and `control.*` requests start, acknowledge, end and configure
 * calls through the same registry the `voice.*` RPCs use. A `cancel` stops one
 * model request when the caller interrupts its reply (`tunnel-requests.ts`).
 */
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { keepVoiceCallLanguage } from "./call-language.js";
import { voiceCallTurnContext } from "./call-turn-context.js";
import { setAgentVoiceConfig } from "./config.js";
import { liveCallUse, resolveVoiceCallConnections, voiceCallKeys } from "./connection.js";
import { runFastVoiceTool } from "./fast-voice-tools.js";
import { deriveGatewayIdFromCredential, deriveVoiceBotCredential, signVoiceStart } from "./gateway-identity.js";
import { TELEPHONY_TRANSPORT } from "./live-session-origin.js";
import { queueRealtimeVoiceTranscript } from "./realtime-transcript.js";
import {
  acknowledgeVoiceSessionPreparation,
  armVoiceSessionPreparationLease,
  endVoiceSession,
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  startVoiceSession,
} from "./sessions.js";
import { beginVoiceTunnelRequest } from "./tunnel-request-marks.js";
import { TunnelRequestsInFlight } from "./tunnel-requests.js";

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

export { deriveGatewayId, deriveVoiceBotCredential, signVoiceStart } from "./gateway-identity.js";

export class VoiceTunnelClient {
  private ws: WebSocket | null = null;
  private readonly voiceBotUrl: string;
  private readonly gatewayId: string;
  // The runtime token stays here: it authorises only this runtime's own model
  // endpoint below. The voice-bot is sent the credential derived from it.
  private readonly gatewayToken: string;
  private readonly credential: string;
  private readonly gatewayPort: number;
  private readonly stateDir: string;
  private readonly logger: Logger;
  private reconnectDelay = 1000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private voiceBotVersion: string | null = null;
  private readonly capabilities = new Set<string>();
  private authenticated = false;
  private readonly requestsInFlight = new TunnelRequestsInFlight();

  constructor(opts: {
    voiceBotUrl: string;
    gatewayToken: string;
    gatewayPort?: number;
    stateDir: string;
    logger: Logger;
  }) {
    this.voiceBotUrl = opts.voiceBotUrl.replace(/\/+$/, "");
    this.gatewayToken = opts.gatewayToken;
    this.credential = deriveVoiceBotCredential(opts.gatewayToken); // secret-scan-ok: derived at runtime
    this.gatewayId = deriveGatewayIdFromCredential(this.credential);
    // Runtime sets PLAYER_ONE_GATEWAY_PORT at startup so the plugin can target
    // its parent's HTTP listener (default 18789, but the macOS menubar app
    // assigns a different port per profile).
    const envPort = Number.parseInt(process.env.PLAYER_ONE_GATEWAY_PORT ?? "", 10);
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
          credential: this.credential, // secret-scan-ok: derived at runtime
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

  /**
   * This gateway's own token for one call start (`voiceTokenV2` on the
   * voice-bot's `/start`): the only start the voice-bot accepts for it.
   */
  signStart(start: { agentId: string; sessionKey: string; expires: number }): string {
    return signVoiceStart(this.credential, { gatewayId: this.gatewayId, ...start });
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

    if (msg.type === "cancel") {
      // The caller interrupted the reply. An unknown or finished id is ignored.
      if (typeof msg.id === "string" && this.requestsInFlight.cancel(msg.id, "cancelled by the voice-bot")) {
        this.logger.info(`[voice-tunnel] request ${msg.id} cancelled by the voice-bot`);
      }
      return;
    }
    // Any other type is ignored, which is how an older runtime treats `cancel`.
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
   * Proxy an LLM request to the local Player One runtime and stream SSE chunks back.
   */
  private async proxyLLMRequest(
    correlationId: string,
    reqHeaders: Record<string, string>,
    reqBody: any,
  ): Promise<void> {
    const url = `http://127.0.0.1:${this.gatewayPort}/v1/chat/completions`;
    const isStreaming = reqBody?.stream === true;

    // Forward the caller's wire headers under our spelling, the one the
    // endpoint's readers ask for first. A voice-bot from before the rename
    // sends the old prefixes, and a current one sends every spelling at once,
    // because it also serves gateways still on the old build; ours wins.
    const headers: Record<string, string> = pickWireHeaders(reqHeaders);
    // Ours last, so a tunnel peer cannot override the surface or the auth by
    // sending a header of the same name.
    headers["Content-Type"] = "application/json";
    headers.Authorization = `Bearer ${this.gatewayToken}`;
    // Model Router: voice-tunnel requests are live calls -- route them via
    // the "voice" surface (latency-sensitive chains, post-call revert).
    headers[ROUTING_SURFACE_HEADER] = "voice";
    // This process's own mark for the request (`tunnel-request-marks.ts`), set last so a peer's header cannot stand in.
    const tunnelMark = beginVoiceTunnelRequest();
    headers[VOICE_TUNNEL_REQUEST_HEADER] = tunnelMark.mark;

    // Aborted by the voice-bot's cancel (tunnel-requests.ts). That is the
    // expected end of a reply the caller interrupted: nothing more is sent for
    // the request and no error is logged.
    const request = this.requestsInFlight.begin(correlationId);
    const aborted = () => request.signal.aborted;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
        signal: request.signal,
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
        if (!aborted()) {
          this.logger.warn(`[voice-tunnel] stream read error: ${textFromUnknown(err)}`);
        }
      } finally {
        reader.releaseLock();
        if (!aborted()) {
          this.send({ type: "stream_end", id: correlationId });
        }
      }
    } catch (err) {
      if (aborted()) {
        return;
      }
      throw err;
    } finally {
      tunnelMark.end();
      this.requestsInFlight.settle(correlationId, request);
    }
  }

  /**
   * Handle a control request (start/ack/end/transcript/tool/language/update-config) by dispatching to
   * the existing voice session functions.
   */
  private async handleControlRequest(correlationId: string, method: string, body: any): Promise<void> {
    const action = method.replace("control.", "");

    if (action === "start") {
      // Same call-start bookkeeping as the voice.session.start RPC: a start
      // against a registered sessionKey or callId is a reconnect, not a new call.
      const namedSessionKey = typeof body?.sessionKey === "string" ? body.sessionKey.trim() : "";
      const namedCallId = typeof body?.callId === "string" ? body.callId.trim() : "";
      const preexistingCall = namedSessionKey
        ? getVoiceSession({ sessionKey: namedSessionKey })
        : namedCallId
          ? getVoiceSession({ callId: namedCallId })
          : undefined;
      // Resolve the selected providers before mutating the live-call registry.
      // Otherwise an invalid direct/control start leaves voice mode stuck on
      // even though the voice-bot never received a usable session.
      // Each direction's key from its provider's connection (voice/connection.ts),
      // on the account the call started on while it can serve.
      const connections = await resolveVoiceCallConnections({
        sttProvider: body?.sttProvider ?? body?.stt_provider ?? preexistingCall?.sttProvider,
        ttsProvider: body?.ttsProvider ?? body?.tts_provider ?? preexistingCall?.ttsProvider,
        sttCredentialId: body?.sttCredentialId ?? body?.stt_credential_id ?? preexistingCall?.sttCredentialId,
        ttsCredentialId: body?.ttsCredentialId ?? body?.tts_credential_id ?? preexistingCall?.ttsCredentialId,
        // The providers were fixed when the call started, so they are named here; each account is still chosen for
        // live calls, a key kept out of them only when no other key of the provider can serve.
        sttUse: liveCallUse(false),
        ttsUse: liveCallUse(false),
        // The turn the call is (T-1207): the registered call's, as the gateway door recorded who started it. The peer
        // (Arc's own voice bot) only names which call; who started it is never taken from its body. A start with no
        // registered call is an unknown turn (outside).
        turnContext: voiceCallTurnContext(preexistingCall),
      });
      const runtime = voiceCallKeys(connections);
      const supportsPreparationAck = this.supportsCapability(VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK);
      // A Fast voice call's tools, opening and chat context, a call's connection cues (a reconnect's none, which this
      // start must keep), and its pause before the caller's turn ends (turn-end.ts), are the gateway's to give
      // (voice.session.start), never the tunnel peer's.
      const {
        realtimeTools: _peerTools,
        realtimeOpening: _peerOpening,
        connectionCues: _peerCues,
        realtimeCues: _peerRealtimeCues,
        realtimeContext: _peerContext,
        turnEndSilenceMs: _peerTurnEnd,
        // Who started the call is the gateway door's to record (`voice.session.start`), never the peer's.
        startedByOrigin: _peerStartedBy,
        startedByOperatorId: _peerStartedByOperatorId,
        startedOnNewRow: _peerStartedOnNewRow,
        // A call's metadata is the gateway's and the phone code's: a peer's start keeps the live record's.
        metadata: _peerMetadata,
        transport: peerTransport,
        ...peerBody
      } = body ?? {};
      const session = startVoiceSession({
        ...peerBody,
        // A phone call starts on its phone line, never from the voice bot; a live call keeps its own transport.
        ...(String(peerTransport ?? "").trim() === TELEPHONY_TRANSPORT ? {} : { transport: peerTransport }),
        instanceIdRequired: supportsPreparationAck,
        // This voice-bot asks for a cut-off reply's rest itself (voice-resume.ts); never on a Fast voice call.
        voiceResume:
          this.supportsCapability(VOICE_TUNNEL_CAPABILITY_VOICE_RESUME) && peerBody.realtimeMode !== true
            ? true
            : undefined,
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
      // chat, since a speech-to-speech model answered instead of the agent.
      // Queued behind any turn running in the chat (`realtime-transcript.ts`)
      // and answered at once, so a line never waits out the voice-bot's timeout.
      const result = queueRealtimeVoiceTranscript({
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

    if (action === "tool") {
      // A fast-voice call's model called one of its tools (`fast-voice-tools.ts`).
      // `ask_agent` runs a whole agent turn, so this can take minutes; the
      // voice-bot's request for a tool waits longer than any tool does.
      const args = body?.arguments;
      const result = await runFastVoiceTool({
        sessionKey: body?.sessionKey,
        callId: body?.callId,
        instanceId: body?.instanceId ?? body?.instance_id,
        toolCallId: body?.toolCallId,
        name: body?.name,
        arguments: args && typeof args === "object" && !Array.isArray(args) ? args : {},
      });
      if (result.status === "refused") {
        this.sendResponse(correlationId, result.reason === "not_realtime_call" ? 409 : 400, {
          error: result.reason,
          message: result.detail,
        });
        return;
      }
      this.sendResponse(correlationId, 200, { ok: true, output: result.output });
      return;
    }

    if (action === "language") {
      // A Fast voice call's set_language, which the voice-bot ran itself: kept on the live call's record so a
      // reconnect of the call opens in it (`call-language.ts`). Never the agent's voice config.
      const result = keepVoiceCallLanguage({
        sessionKey: body?.sessionKey,
        callId: body?.callId,
        instanceId: body?.instanceId ?? body?.instance_id,
        language: body?.language,
      });
      if (result.status === "refused") {
        this.sendResponse(correlationId, result.reason === "not_realtime_call" ? 409 : 400, {
          error: result.reason,
          message: result.detail,
        });
        return;
      }
      this.sendResponse(correlationId, 200, { ok: true, language: result.language });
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
    // The voice bot is not the owner: a model failure's full reason stays here.
    const told = shortenOwnerFailureIn(body);
    this.send({
      type: "response",
      id: correlationId,
      status,
      body: typeof told === "string" ? told : JSON.stringify(told),
    });
  }

  private send(msg: any): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
