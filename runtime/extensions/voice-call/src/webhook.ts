import http from "node:http";
import { URL } from "node:url";
import {
  describeConnectionUnavailable,
  providerAccessStatus,
  providerEndpoint,
  resolveProviderAccess,
} from "player-one/plugin-sdk/provider-auth";
import {
  callerTurnContext,
  PHONE_LINE_FAILURE_TEXT,
  PHONE_LINE_LISTENING_USE,
  phoneLinePoolNow,
  resolvePhoneLinePool,
  runInPhoneLineTurn,
} from "player-one/plugin-sdk/speech-runtime";
import { createWebhookInFlightLimiter, WEBHOOK_BODY_READ_DEFAULTS } from "player-one/plugin-sdk/webhook-ingress";
import { isRequestBodyLimitError, readRequestBodyWithLimit, requestBodyErrorToText } from "../api.js";
import { type CallPoolAnswer, CallPools } from "./call-pool.js";
import { normalizeVoiceCallConfig, phoneLineOf, type VoiceCallConfig } from "./config.js";
import type { CoreAgentDeps, CoreConfig } from "./core-bridge.js";
import { getHeader } from "./http-headers.js";
import type { CallManager } from "./manager.js";
import { isRefusedByPool } from "./manager/state.js";
import type { MediaStreamConfig } from "./media-stream.js";
import { MediaStreamHandler } from "./media-stream.js";
import type { VoiceCallProvider } from "./providers/base.js";
import { OpenAIRealtimeSTTProvider } from "./providers/stt-openai-realtime.js";
import type { TwilioProvider } from "./providers/twilio.js";
import type { AccountPoolRefusal, CallRecord, NormalizedEvent, WebhookContext } from "./types.js";
import { startStaleCallReaper } from "./webhook/stale-call-reaper.js";

/** Where the Realtime transcription socket goes (providers/stt-openai-realtime.ts). */
const OPENAI_PUBLIC_ROOT = "https://api.openai.com";

const OWN_ENDPOINT_REFUSAL =
  "OpenAI's connection names an endpoint of its own, and Realtime transcription reaches OpenAI only at its public address, so its key is not sent there.";

/**
 * Whether a connection's endpoint is OpenAI's public one (with or without its
 * version), the only one the Realtime socket reaches. A connection with an
 * endpoint of its own (a gateway, whose key is for it) is never sent there.
 */
function isOpenAIPublicEndpoint(baseUrl: string | undefined): boolean {
  const root = baseUrl?.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  return !root || root === OPENAI_PUBLIC_ROOT;
}

const MAX_WEBHOOK_BODY_BYTES = WEBHOOK_BODY_READ_DEFAULTS.preAuth.maxBytes;
const WEBHOOK_BODY_TIMEOUT_MS = WEBHOOK_BODY_READ_DEFAULTS.preAuth.timeoutMs;
const STREAM_DISCONNECT_HANGUP_GRACE_MS = 2000;
type WebhookHeaderGateResult =
  | { ok: true }
  | {
      ok: false;
      reason: string;
    };

type WebhookResponsePayload = {
  statusCode: number;
  body: string;
  headers?: Record<string, string>;
};

function buildRequestUrl(
  requestUrl: string | undefined,
  requestHost: string | undefined,
  fallbackHost = "localhost",
): URL {
  return new URL(requestUrl ?? "/", `http://${requestHost ?? fallbackHost}`);
}

function normalizeWebhookResponse(parsed: {
  statusCode?: number;
  providerResponseHeaders?: Record<string, string>;
  providerResponseBody?: string;
}): WebhookResponsePayload {
  return {
    statusCode: parsed.statusCode ?? 200,
    headers: parsed.providerResponseHeaders,
    body: parsed.providerResponseBody ?? "OK",
  };
}

/**
 * HTTP server for receiving voice call webhooks from providers.
 * Supports WebSocket upgrades for media streams when streaming is enabled.
 */
export class VoiceCallWebhookServer {
  private server: http.Server | null = null;
  private listeningUrl: string | null = null;
  private config: VoiceCallConfig;
  private manager: CallManager;
  private provider: VoiceCallProvider;
  private coreConfig: CoreConfig | null;
  private agentRuntime: CoreAgentDeps | null;
  private stopStaleCallReaper: (() => void) | null = null;
  private readonly webhookInFlightLimiter = createWebhookInFlightLimiter();
  private readonly callPools: CallPools;

  /** Media stream handler for bidirectional audio (when streaming enabled) */
  private mediaStreamHandler: MediaStreamHandler | null = null;
  /** Delayed auto-hangup timers keyed by provider call ID after stream disconnect. */
  private pendingDisconnectHangups = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    config: VoiceCallConfig,
    manager: CallManager,
    provider: VoiceCallProvider,
    coreConfig?: CoreConfig,
    agentRuntime?: CoreAgentDeps,
  ) {
    this.config = normalizeVoiceCallConfig(config);
    this.callPools = new CallPools(this.config);
    this.manager = manager;
    this.provider = provider;
    this.coreConfig = coreConfig ?? null;
    this.agentRuntime = agentRuntime ?? null;

    // Initialize media stream handler if streaming is enabled
    if (this.config.streaming.enabled) {
      this.initializeMediaStreaming();
    }
  }

  /**
   * Get the media stream handler (for wiring to provider).
   */
  getMediaStreamHandler(): MediaStreamHandler | null {
    return this.mediaStreamHandler;
  }

  private clearPendingDisconnectHangup(providerCallId: string): void {
    const existing = this.pendingDisconnectHangups.get(providerCallId);
    if (!existing) {
      return;
    }
    clearTimeout(existing);
    this.pendingDisconnectHangups.delete(providerCallId);
  }

  /** Whether the line answers what is said on this call: every inbound call, and an outbound conversation. */
  private autoResponds(call: CallRecord): boolean {
    return call.direction === "inbound" || call.metadata?.mode === "conversation";
  }

  /**
   * Speak the initial message, or tell the caller that the line can't answer. The pool is asked before anything is said
   * or heard. Answers whether the call may be listened to, without waiting for the message to be spoken.
   */
  private async openConversation(providerCallId: string): Promise<boolean> {
    const call = this.manager.getCallByProviderCallId(providerCallId);
    if (call && this.autoResponds(call) && (await this.endIfPoolCannotAnswer(call))) {
      return false;
    }
    this.manager.speakInitialMessage(providerCallId).catch((err) => {
      console.warn(`[voice-call] Failed to speak initial message:`, err);
    });
    return true;
  }

  /**
   * Why an outbound conversation could not be held now, asked before it is dialled. What it pays from is settled when it
   * connects.
   */
  async refusalBeforeDialling(from: string | undefined): Promise<AccountPoolRefusal | undefined> {
    return await this.poolRefusal(() => this.callPools.before(from));
  }

  /** The account pool a live call was settled on; none is the Default Pool. Throws when none could be settled. */
  async poolOfCall(providerCallId: string): Promise<string | undefined> {
    const call = this.manager.getCallByProviderCallId(providerCallId);
    if (!call) {
      throw new Error("The call has ended");
    }
    const settled = await this.callPools.of(call);
    if (settled.kind === "refused") {
      throw new Error(settled.reason);
    }
    return settled.pool.poolId;
  }

  /** Why the account pool `settle` answers can't listen, answer or speak now, or undefined when it can. */
  private async poolRefusal(settle: () => Promise<CallPoolAnswer>): Promise<AccountPoolRefusal | undefined> {
    const { line, poolId } = phoneLineOf(this.config);
    let settled: CallPoolAnswer | undefined;
    try {
      settled = await settle();
      if (settled.kind === "refused") {
        return settled;
      }
      const ownEndpoint = !isOpenAIPublicEndpoint(providerEndpoint("openai"));
      const pool = await resolvePhoneLinePool({
        line,
        ...settled.pool,
        voice: {
          cfg: this.coreConfig ?? {},
          listeningProvider: "openai",
          ...(ownEndpoint ? { cannotListen: OWN_ENDPOINT_REFUSAL } : {}),
          speaking: true,
        },
      });
      return pool.kind === "refused" ? pool : undefined;
    } catch (err) {
      // A check that fails must not leave the caller in silence.
      console.error(`[voice-call] The line's account pool could not be checked:`, err);
      const pool = settled?.kind === "settled" ? (settled.pool.poolId ?? "default") : poolId;
      return { line, ...(pool ? { pool } : {}), reason: "The pool couldn't be checked." };
    }
  }

  /** When the line's account pool can't be used, the caller is told and the call ends. Answers whether it does. */
  private async endIfPoolCannotAnswer(call: CallRecord): Promise<boolean> {
    const refusal = await this.poolRefusal(() => this.callPools.of(call));
    if (!refusal) {
      return false;
    }
    await this.manager.endRefusedByPool(call, refusal, PHONE_LINE_FAILURE_TEXT);
    return true;
  }

  private shouldSuppressBargeInForInitialMessage(call: CallRecord | undefined): boolean {
    if (!call || call.direction !== "outbound") {
      return false;
    }

    // Suppress only while the initial greeting is actively being played.
    // If playback fails and the call leaves "speaking", do not block auto-response.
    if (call.state !== "speaking") {
      return false;
    }

    const mode = (call.metadata?.mode as string | undefined) ?? "conversation";
    if (mode !== "conversation") {
      return false;
    }

    const initialMessage = typeof call.metadata?.initialMessage === "string" ? call.metadata.initialMessage.trim() : "";
    return initialMessage.length > 0;
  }

  /**
   * The key the Realtime transcription runs on: OpenAI's connection
   * (Admin → Accounts), through the provider access seam, read each time a
   * stream opens, so a key replaced on the connection serves the next call.
   * Never a key of the plugin's own or one in the environment
   * (one-provider-connection, phase 6).
   */
  private async resolveRealtimeKey(providerCallId: string): Promise<string> {
    // The call's own pool, also when the socket reconnects during the call.
    const poolId = await this.poolOfCall(providerCallId);
    // A caller's turn (T-1207): an OpenAI account off for other people never listens on a call.
    const access = await runInPhoneLineTurn(poolId, () =>
      resolveProviderAccess({
        provider: "openai",
        cfg: this.coreConfig ?? undefined,
        turnContext: callerTurnContext(poolId),
        ...PHONE_LINE_LISTENING_USE,
      }),
    );
    if (!access.ok) {
      throw new Error(describeConnectionUnavailable(access.provider, access.reason));
    }
    if (!isOpenAIPublicEndpoint(access.baseUrl)) {
      throw new Error(OWN_ENDPOINT_REFUSAL);
    }
    return access.apiKey;
  }

  /** Why a new caller couldn't be listened to now, for the log at the start; undefined when nothing is known against it. */
  private newCallerListeningRefusal(): string | undefined {
    const pool = phoneLinePoolNow(phoneLineOf(this.config));
    if (!pool) {
      return "The account pools of new callers' project can't be read.";
    }
    // The stream only ever listens to callers, so whether it can is read for a caller's turn (T-1207).
    const access = runInPhoneLineTurn(pool.poolId, () =>
      providerAccessStatus({
        provider: "openai",
        cfg: this.coreConfig ?? undefined,
        turnContext: callerTurnContext(pool.poolId),
        ...PHONE_LINE_LISTENING_USE,
      }),
    );
    if (!access.ok) {
      return describeConnectionUnavailable(access.provider, access.reason);
    }
    return isOpenAIPublicEndpoint(providerEndpoint("openai")) ? undefined : OWN_ENDPOINT_REFUSAL;
  }

  /**
   * Initialize media streaming with OpenAI Realtime STT. The stream is set up even when nothing can listen now: an
   * inbound caller reaches the line through it, and is told there when the line can't answer (`openConversation`, which
   * asks for each call).
   */
  private initializeMediaStreaming(): void {
    const streaming = this.config.streaming;
    const refusal = this.newCallerListeningRefusal();
    if (refusal) {
      console.warn(
        `[voice-call] Realtime transcription cannot run now, so new callers are told the line can't answer. ${refusal}`,
      );
    }

    const sttProvider = new OpenAIRealtimeSTTProvider({
      apiKey: async (call) => await this.resolveRealtimeKey(call),
      model: streaming.sttModel,
      silenceDurationMs: streaming.silenceDurationMs,
      vadThreshold: streaming.vadThreshold,
    });

    const streamConfig: MediaStreamConfig = {
      sttProvider,
      preStartTimeoutMs: streaming.preStartTimeoutMs,
      maxPendingConnections: streaming.maxPendingConnections,
      maxPendingConnectionsPerIp: streaming.maxPendingConnectionsPerIp,
      maxConnections: streaming.maxConnections,
      shouldAcceptStream: ({ callId, token }) => {
        const call = this.manager.getCallByProviderCallId(callId);
        if (!call) {
          return false;
        }
        if (this.provider.name === "twilio") {
          const twilio = this.provider as TwilioProvider;
          if (!twilio.isValidStreamToken(callId, token)) {
            console.warn(`[voice-call] Rejecting media stream: invalid token for ${callId}`);
            return false;
          }
        }
        return true;
      },
      onTranscript: (providerCallId, transcript) => {
        // What the caller said never reaches the log: the call id and the transcript's size only.
        console.log(`[voice-call] Transcript for ${providerCallId} (chars=${transcript.length})`);
        const call = this.manager.getCallByProviderCallId(providerCallId);
        if (!call) {
          console.warn(`[voice-call] No active call found for provider ID: ${providerCallId}`);
          return;
        }
        if (isRefusedByPool(call)) {
          return;
        }
        const suppressBargeIn = this.shouldSuppressBargeInForInitialMessage(call);
        if (suppressBargeIn) {
          console.log(
            `[voice-call] Ignoring barge transcript while initial message is still playing (${providerCallId})`,
          );
          return;
        }

        // Clear TTS queue on barge-in (user started speaking, interrupt current playback)
        if (this.provider.name === "twilio") {
          (this.provider as TwilioProvider).clearTtsQueue(providerCallId);
        }

        // Create a speech event and process it through the manager
        const event: NormalizedEvent = {
          id: `stream-transcript-${Date.now()}`,
          type: "call.speech",
          callId: call.callId,
          providerCallId,
          timestamp: Date.now(),
          transcript,
          isFinal: true,
        };
        this.manager.processEvent(event);

        if (this.autoResponds(call)) {
          this.handleInboundResponse(call.callId, transcript).catch((err) => {
            console.warn(`[voice-call] Failed to auto-respond:`, err);
          });
        }
      },
      onSpeechStart: (providerCallId) => {
        if (this.provider.name !== "twilio") {
          return;
        }
        const call = this.manager.getCallByProviderCallId(providerCallId);
        if (this.shouldSuppressBargeInForInitialMessage(call)) {
          return;
        }
        (this.provider as TwilioProvider).clearTtsQueue(providerCallId);
      },
      onPartialTranscript: (callId, partial) => {
        console.log(`[voice-call] Partial for ${callId} (chars=${partial.length})`);
      },
      onConnect: (callId, streamSid) => {
        console.log(`[voice-call] Media stream connected: ${callId} -> ${streamSid}`);
        this.clearPendingDisconnectHangup(callId);

        // Register stream with provider for TTS routing
        if (this.provider.name === "twilio") {
          (this.provider as TwilioProvider).registerCallStream(callId, streamSid);
        }

        return this.openConversation(callId);
      },
      onDisconnect: (callId, streamSid) => {
        console.log(`[voice-call] Media stream disconnected: ${callId} (${streamSid})`);
        if (this.provider.name === "twilio") {
          (this.provider as TwilioProvider).unregisterCallStream(callId, streamSid);
        }

        this.clearPendingDisconnectHangup(callId);
        if (isRefusedByPool(this.manager.getCallByProviderCallId(callId))) {
          // The closing sentence took the stream's place, and ends the call itself.
          return;
        }
        const timer = setTimeout(() => {
          this.pendingDisconnectHangups.delete(callId);
          const disconnectedCall = this.manager.getCallByProviderCallId(callId);
          if (!disconnectedCall) {
            return;
          }

          if (this.provider.name === "twilio") {
            const twilio = this.provider as TwilioProvider;
            if (twilio.hasRegisteredStream(callId)) {
              return;
            }
          }

          console.log(`[voice-call] Auto-ending call ${disconnectedCall.callId} after stream disconnect grace`);
          void this.manager.endCall(disconnectedCall.callId).catch((err) => {
            console.warn(`[voice-call] Failed to auto-end call ${disconnectedCall.callId}:`, err);
          });
        }, STREAM_DISCONNECT_HANGUP_GRACE_MS);
        timer.unref?.();
        this.pendingDisconnectHangups.set(callId, timer);
      },
    };

    this.mediaStreamHandler = new MediaStreamHandler(streamConfig);
    console.log("[voice-call] Media streaming initialized");
  }

  /**
   * Start the webhook server.
   * Idempotent: returns immediately if the server is already listening.
   */
  async start(): Promise<string> {
    const { port, bind, path: webhookPath } = this.config.serve;
    const streamPath = this.config.streaming.streamPath;

    // Guard: if a server is already listening, return the existing URL.
    // This prevents EADDRINUSE when start() is called more than once on the
    // same instance (e.g. during config hot-reload or concurrent ensureRuntime).
    if (this.server?.listening) {
      return this.listeningUrl ?? this.resolveListeningUrl(bind, webhookPath);
    }

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this.handleRequest(req, res, webhookPath).catch((err) => {
          console.error("[voice-call] Webhook error:", err);
          res.statusCode = 500;
          res.end("Internal Server Error");
        });
      });

      // Handle WebSocket upgrades for media streams
      if (this.mediaStreamHandler) {
        this.server.on("upgrade", (request, socket, head) => {
          const path = this.getUpgradePathname(request);
          if (path === streamPath) {
            console.log("[voice-call] WebSocket upgrade for media stream");
            this.mediaStreamHandler?.handleUpgrade(request, socket, head);
          } else {
            socket.destroy();
          }
        });
      }

      this.server.on("error", reject);

      this.server.listen(port, bind, () => {
        const url = this.resolveListeningUrl(bind, webhookPath);
        this.listeningUrl = url;
        console.log(`[voice-call] Webhook server listening on ${url}`);
        if (this.mediaStreamHandler) {
          const address = this.server?.address();
          const actualPort = address && typeof address === "object" ? address.port : this.config.serve.port;
          console.log(`[voice-call] Media stream WebSocket on ws://${bind}:${actualPort}${streamPath}`);
        }
        resolve(url);

        // Start the stale call reaper if configured
        this.stopStaleCallReaper = startStaleCallReaper({
          manager: this.manager,
          staleCallReaperSeconds: this.config.staleCallReaperSeconds,
        });
      });
    });
  }

  /**
   * Stop the webhook server.
   */
  async stop(): Promise<void> {
    for (const timer of this.pendingDisconnectHangups.values()) {
      clearTimeout(timer);
    }
    this.pendingDisconnectHangups.clear();
    this.webhookInFlightLimiter.clear();

    if (this.stopStaleCallReaper) {
      this.stopStaleCallReaper();
      this.stopStaleCallReaper = null;
    }
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => {
          this.server = null;
          this.listeningUrl = null;
          resolve();
        });
      } else {
        this.listeningUrl = null;
        resolve();
      }
    });
  }

  private resolveListeningUrl(bind: string, webhookPath: string): string {
    const address = this.server?.address();
    if (address && typeof address === "object") {
      const host = address.address && address.address.length > 0 ? address.address : bind;
      const normalizedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      return `http://${normalizedHost}:${address.port}${webhookPath}`;
    }
    return `http://${bind}:${this.config.serve.port}${webhookPath}`;
  }

  private getUpgradePathname(request: http.IncomingMessage): string | null {
    try {
      return buildRequestUrl(request.url, request.headers.host).pathname;
    } catch {
      return null;
    }
  }

  private normalizeWebhookPathForMatch(pathname: string): string {
    const trimmed = pathname.trim();
    if (!trimmed) {
      return "/";
    }
    const prefixed = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    if (prefixed === "/") {
      return prefixed;
    }
    return prefixed.endsWith("/") ? prefixed.slice(0, -1) : prefixed;
  }

  private isWebhookPathMatch(requestPath: string, configuredPath: string): boolean {
    return this.normalizeWebhookPathForMatch(requestPath) === this.normalizeWebhookPathForMatch(configuredPath);
  }

  /**
   * Handle incoming HTTP request.
   */
  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse, webhookPath: string): Promise<void> {
    const payload = await this.runWebhookPipeline(req, webhookPath);
    this.writeWebhookResponse(res, payload);
  }

  private async runWebhookPipeline(req: http.IncomingMessage, webhookPath: string): Promise<WebhookResponsePayload> {
    const url = buildRequestUrl(req.url, req.headers.host);

    if (url.pathname === "/voice/hold-music") {
      return {
        statusCode: 200,
        headers: { "Content-Type": "text/xml" },
        body: `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">All agents are currently busy. Please hold.</Say>
  <Play loop="0">https://s3.amazonaws.com/com.twilio.music.classical/BusyStrings.mp3</Play>
</Response>`,
      };
    }

    if (!this.isWebhookPathMatch(url.pathname, webhookPath)) {
      return { statusCode: 404, body: "Not Found" };
    }

    if (req.method !== "POST") {
      return { statusCode: 405, body: "Method Not Allowed" };
    }

    const headerGate = this.verifyPreAuthWebhookHeaders(req.headers);
    if (!headerGate.ok) {
      console.warn(`[voice-call] Webhook rejected before body read: ${headerGate.reason}`);
      return { statusCode: 401, body: "Unauthorized" };
    }

    const inFlightKey = req.socket.remoteAddress ?? "";
    if (!this.webhookInFlightLimiter.tryAcquire(inFlightKey)) {
      console.warn(`[voice-call] Webhook rejected before body read: too many in-flight requests`);
      return { statusCode: 429, body: "Too Many Requests" };
    }

    try {
      let body = "";
      try {
        body = await this.readBody(req, MAX_WEBHOOK_BODY_BYTES, WEBHOOK_BODY_TIMEOUT_MS);
      } catch (err) {
        if (isRequestBodyLimitError(err, "PAYLOAD_TOO_LARGE")) {
          return { statusCode: 413, body: "Payload Too Large" };
        }
        if (isRequestBodyLimitError(err, "REQUEST_BODY_TIMEOUT")) {
          return { statusCode: 408, body: requestBodyErrorToText("REQUEST_BODY_TIMEOUT") };
        }
        throw err;
      }

      const ctx: WebhookContext = {
        headers: req.headers as Record<string, string | string[] | undefined>,
        rawBody: body,
        url: url.toString(),
        method: "POST",
        query: Object.fromEntries(url.searchParams),
        remoteAddress: req.socket.remoteAddress ?? undefined,
      };

      const verification = this.provider.verifyWebhook(ctx);
      if (!verification.ok) {
        console.warn(`[voice-call] Webhook verification failed: ${verification.reason}`);
        return { statusCode: 401, body: "Unauthorized" };
      }
      if (!verification.verifiedRequestKey) {
        console.warn("[voice-call] Webhook verification succeeded without request identity key");
        return { statusCode: 401, body: "Unauthorized" };
      }

      const parsed = this.provider.parseWebhookEvent(ctx, {
        verifiedRequestKey: verification.verifiedRequestKey,
      });

      if (verification.isReplay) {
        console.warn("[voice-call] Replay detected; skipping event side effects");
      } else {
        this.processParsedEvents(parsed.events);
      }

      return normalizeWebhookResponse(parsed);
    } finally {
      this.webhookInFlightLimiter.release(inFlightKey);
    }
  }

  private verifyPreAuthWebhookHeaders(headers: http.IncomingHttpHeaders): WebhookHeaderGateResult {
    if (this.config.skipSignatureVerification) {
      return { ok: true };
    }
    switch (this.provider.name) {
      case "telnyx": {
        const signature = getHeader(headers, "telnyx-signature-ed25519");
        const timestamp = getHeader(headers, "telnyx-timestamp");
        if (signature && timestamp) {
          return { ok: true };
        }
        return { ok: false, reason: "missing Telnyx signature or timestamp header" };
      }
      case "twilio":
        if (getHeader(headers, "x-twilio-signature")) {
          return { ok: true };
        }
        return { ok: false, reason: "missing X-Twilio-Signature header" };
      case "plivo": {
        const hasV3 =
          Boolean(getHeader(headers, "x-plivo-signature-v3")) &&
          Boolean(getHeader(headers, "x-plivo-signature-v3-nonce"));
        const hasV2 =
          Boolean(getHeader(headers, "x-plivo-signature-v2")) &&
          Boolean(getHeader(headers, "x-plivo-signature-v2-nonce"));
        if (hasV3 || hasV2) {
          return { ok: true };
        }
        return { ok: false, reason: "missing Plivo signature headers" };
      }
      default:
        return { ok: true };
    }
  }

  private processParsedEvents(events: NormalizedEvent[]): void {
    for (const event of events) {
      try {
        this.manager.processEvent(event);
      } catch (err) {
        console.error(`[voice-call] Error processing event ${event.type}:`, err);
      }
    }
  }

  private writeWebhookResponse(res: http.ServerResponse, payload: WebhookResponsePayload): void {
    res.statusCode = payload.statusCode;
    if (payload.headers) {
      for (const [key, value] of Object.entries(payload.headers)) {
        res.setHeader(key, value);
      }
    }
    res.end(payload.body);
  }

  /**
   * Read request body as string with timeout protection.
   */
  private readBody(req: http.IncomingMessage, maxBytes: number, timeoutMs = WEBHOOK_BODY_TIMEOUT_MS): Promise<string> {
    return readRequestBodyWithLimit(req, { maxBytes, timeoutMs });
  }

  /** Speak on the call; when that fails because the line's pool can't speak, the carrier's voice says so. */
  private async speakOrEnd(call: CallRecord, text: string): Promise<void> {
    const spoken = await this.manager.speak(call.callId, text);
    if (!spoken.success && !isRefusedByPool(call)) {
      await this.endIfPoolCannotAnswer(call);
    }
  }

  /**
   * Handle auto-response for inbound calls using the agent system.
   * Supports tool calling for richer voice interactions.
   */
  private async handleInboundResponse(callId: string, userMessage: string): Promise<void> {
    console.log(`[voice-call] Auto-responding to inbound call ${callId} (chars=${userMessage.length})`);

    // Get call context for conversation history
    const call = this.manager.getCall(callId);
    if (!call) {
      console.warn(`[voice-call] Call ${callId} not found for auto-response`);
      return;
    }

    if (!this.coreConfig) {
      console.warn("[voice-call] Core config missing; skipping auto-response");
      return;
    }
    if (!this.agentRuntime) {
      console.warn("[voice-call] Agent runtime missing; skipping auto-response");
      return;
    }

    try {
      const { generateVoiceResponse } = await import("./response-generator.js");

      const { coreConfig, agentRuntime } = this;
      const settled = await this.callPools.of(call);
      if (settled.kind === "refused") {
        await this.manager.endRefusedByPool(call, settled, PHONE_LINE_FAILURE_TEXT);
        return;
      }
      const { pool } = settled;
      const result = await runInPhoneLineTurn(pool.poolId, () =>
        generateVoiceResponse({
          voiceConfig: this.config,
          pool,
          coreConfig,
          agentRuntime,
          callId,
          from: call.from,
          transcript: call.transcript,
          userMessage,
        }),
      );

      if (result.error) {
        console.error(`[voice-call] Response generation error: ${result.error}`);
        if (result.poolRefusal) {
          await this.manager.endRefusedByPool(call, result.poolRefusal, PHONE_LINE_FAILURE_TEXT);
        } else {
          await this.speakOrEnd(call, PHONE_LINE_FAILURE_TEXT);
        }
        return;
      }

      if (result.text) {
        console.log(`[voice-call] AI response for ${callId} (chars=${result.text.length})`);
        await this.speakOrEnd(call, result.text);
      }
    } catch (err) {
      console.error(`[voice-call] Auto-response error:`, err);
    }
  }
}
