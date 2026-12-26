/**
 * The coverage the tunnel move owes: `plugin/src/voice-tunnel.ts` had none.
 *
 * This is the runtime's only outbound socket to the voice-bot, and everything
 * on it is live-call machinery: the capability handshake decides whether
 * preparation leases are armed at all, the control dispatch starts and ends
 * real calls, and the LLM proxy carries every spoken turn. None of it was
 * pinned, and the failures it can produce are quiet ones -- a capability that
 * stops being negotiated, a routing header that stops being sent, a reconnect
 * that hammers the voice-bot instead of backing off.
 *
 * `ws` is doubled with an event-emitting fake rather than a real socket, so the
 * module under test is unchanged: it still does `new WebSocket(url)`.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The fake socket is defined INSIDE vi.hoisted with no imports of its own: a
// hoisted factory runs before this module's imports are initialised, so
// reaching for `node:events` here is a "cannot access before initialization"
// at collect time. A dozen lines of emitter is the cheaper answer.
const { sockets, FakeWebSocket } = vi.hoisted(() => {
  const sockets: FakeSocket[] = [];
  type Handler = (...args: unknown[]) => void;
  class FakeSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 1;
    sent: string[] = [];
    closed?: { code: number; reason: string };
    private handlers = new Map<string, Handler[]>();
    constructor(public url: string) {
      sockets.push(this);
    }
    on(event: string, handler: Handler): this {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }
    off(event: string, handler: Handler): this {
      this.handlers.set(
        event,
        (this.handlers.get(event) ?? []).filter((h) => h !== handler),
      );
      return this;
    }
    listenerCount(event: string): number {
      return (this.handlers.get(event) ?? []).length;
    }
    emit(event: string, ...args: unknown[]): void {
      // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: a handler may unsubscribe while it is being called.
      for (const handler of [...(this.handlers.get(event) ?? [])]) {
        handler(...args);
      }
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(code: number, reason: string): void {
      this.closed = { code, reason };
      this.readyState = 3;
    }
    frames(): Array<Record<string, unknown>> {
      return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    }
  }
  return { sockets, FakeWebSocket: FakeSocket };
});

type FakeSocket = InstanceType<typeof FakeWebSocket>;

vi.mock("ws", () => ({ default: FakeWebSocket }));

const { sessions, credentials, config, callLanguage } = vi.hoisted(() => ({
  callLanguage: { keepVoiceCallLanguage: vi.fn() },
  sessions: {
    acknowledgeVoiceSessionPreparation: vi.fn(),
    armVoiceSessionPreparationLease: vi.fn(),
    endVoiceSession: vi.fn(),
    getVoiceSession: vi.fn(),
    primeVoiceCall: vi.fn(async () => ({ runId: "run-1" })),
    recordVoiceCallEnded: vi.fn(),
    startVoiceSession: vi.fn(),
  },
  credentials: { resolveVoiceCallConnections: vi.fn(async (): Promise<Record<string, unknown>> => ({})) },
  config: { setAgentVoiceConfig: vi.fn() },
}));

vi.mock("./sessions.js", () => sessions);
vi.mock("./connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connection.js")>()),
  resolveVoiceCallConnections: credentials.resolveVoiceCallConnections,
}));
vi.mock("./config.js", () => config);
vi.mock("./call-language.js", () => callLanguage);

const {
  deriveGatewayId,
  deriveVoiceBotCredential,
  signVoiceStart,
  VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK,
  VoiceTunnelClient,
} = await import("./tunnel.js");

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function build(opts: Partial<{ voiceBotUrl: string; gatewayPort: number }> = {}) {
  return new VoiceTunnelClient({
    voiceBotUrl: opts.voiceBotUrl ?? "https://voice.example",
    gatewayToken: "tok-abc",
    gatewayPort: opts.gatewayPort,
    stateDir: "/state",
    logger,
  });
}

/** Bring a client up to the authenticated, capability-negotiated state. */
function connected(capabilities: string[] = [VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK]) {
  const client = build();
  client.connect();
  const socket = sockets.at(-1)!;
  socket.emit("open");
  socket.emit("message", JSON.stringify({ type: "auth_ok", gatewayId: "gw", version: "9.9.9", capabilities }));
  return { client, socket };
}

async function control(socket: FakeSocket, method: string, body: unknown): Promise<unknown> {
  socket.sent.length = 0;
  socket.emit("message", JSON.stringify({ type: "request", id: "c1", method, body }));
  await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));
  const frame = socket.frames().at(-1)!;
  return { status: frame.status, body: JSON.parse(String(frame.body)) };
}

beforeEach(() => {
  sockets.length = 0;
  vi.clearAllMocks();
  sessions.primeVoiceCall.mockResolvedValue({ runId: "run-1" });
  credentials.resolveVoiceCallConnections.mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
});

describe("gateway identity", () => {
  it("derives a stable 32-hex id from the credential, not from the token", () => {
    const id = deriveGatewayId("tok-abc");
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(deriveGatewayId("tok-abc")).toBe(id);
    expect(deriveGatewayId("tok-abd")).not.toBe(id);
    // The token itself must not be recoverable from, or present in, the id.
    expect(id).not.toContain("tok-abc");
    // Nor is the id a plain hash of the token.
    expect(id.startsWith(createHash("sha256").update("tok-abc").digest("hex").slice(0, 16))).toBe(false);
  });

  it("reports the id it authenticates with", () => {
    const client = build();
    expect(client.getGatewayId()).toBe(deriveGatewayId("tok-abc"));
  });

  // The same vector is in services/voice-bot/tests/test_voice_auth.py: the
  // voice-bot checks the id against the credential this runtime sends and the
  // start signature against that credential, so the two sides must agree to
  // the byte.
  it("derives the credential, the id and a start signature exactly as the voice-bot checks them", () => {
    const credential = deriveVoiceBotCredential("tok-abc"); // secret-scan-ok: shared test vector
    expect(credential).toBe("df7c4f6449838fb593e23b35a2d18b304ee009acca4e63ef88080addfeb2e3f1");
    expect(deriveGatewayId("tok-abc")).toBe("f66356aecd4433d026d4ba5cd465cdda");
    expect(build().getGatewayId()).toBe("f66356aecd4433d026d4ba5cd465cdda");
    expect(
      signVoiceStart(credential, {
        gatewayId: "f66356aecd4433d026d4ba5cd465cdda",
        agentId: "main",
        sessionKey: "agent:main:main",
        expires: 1700000000,
      }),
    ).toBe("b3391084ee959fce752e1d0425e0f2052d4a0487d8d4e21555abfd357da447a7");
    expect(build().signStart({ agentId: "main", sessionKey: "agent:main:main", expires: 1700000000 })).toBe(
      "b3391084ee959fce752e1d0425e0f2052d4a0487d8d4e21555abfd357da447a7",
    );
  });
});

describe("connecting", () => {
  it("appends /tunnel once, never twice", () => {
    build().connect();
    expect(sockets.at(-1)!.url).toBe("https://voice.example/tunnel");
    build({ voiceBotUrl: "https://voice.example/tunnel" }).connect();
    expect(sockets.at(-1)!.url).toBe("https://voice.example/tunnel");
    build({ voiceBotUrl: "https://voice.example///" }).connect();
    expect(sockets.at(-1)!.url).toBe("https://voice.example/tunnel");
  });

  it("sends auth on open with the gateway id and the credential, never the runtime token", () => {
    const client = build();
    client.connect();
    const socket = sockets.at(-1)!;
    socket.emit("open");
    // The voice-bot accepts the tunnel only when sha256(credential)[:32] == gatewayId.
    expect(socket.frames()).toEqual([
      {
        type: "auth",
        gatewayId: client.getGatewayId(),
        credential: deriveVoiceBotCredential("tok-abc"), // secret-scan-ok: derived test value
      },
    ]);
    expect(client.getGatewayId()).toBe(
      createHash("sha256").update(deriveVoiceBotCredential("tok-abc")).digest("hex").slice(0, 32),
    );
    expect(socket.sent.join("\n")).not.toContain("tok-abc");
  });

  it("is not connected, and claims no capability, before auth_ok", () => {
    const client = build();
    client.connect();
    const socket = sockets.at(-1)!;
    socket.emit("open");
    // The socket is OPEN but unauthenticated: capabilities must stay off, or a
    // lease is armed for a voice-bot that never agreed to acknowledge it.
    expect(client.isConnected()).toBe(true);
    expect(client.supportsCapability(VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK)).toBe(false);
    socket.emit(
      "message",
      JSON.stringify({
        type: "auth_ok",
        capabilities: [VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK],
      }),
    );
    expect(client.supportsCapability(VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK)).toBe(true);
  });

  it("negotiates only the capabilities the voice-bot sent, trimmed", () => {
    const { client } = connected(["  preparation-ack-v1  ", "other", 7 as unknown as string]);
    expect(client.supportsCapability("preparation-ack-v1")).toBe(true);
    expect(client.supportsCapability("other")).toBe(true);
    expect(client.supportsCapability("absent")).toBe(false);
  });

  it("reports the voice-bot version and the connection in status()", () => {
    const { client } = connected();
    expect(client.status()).toEqual({
      configured: true,
      connected: true,
      gatewayId: client.getGatewayId(),
      voiceBotUrl: "https://voice.example",
      voiceBotVersion: "9.9.9",
    });
  });

  it("drops capabilities and the connection on close", () => {
    vi.useFakeTimers();
    const { client, socket } = connected();
    socket.readyState = 3;
    socket.emit("close", 1006, Buffer.from("gone"));
    expect(client.isConnected()).toBe(false);
    expect(client.supportsCapability(VOICE_TUNNEL_CAPABILITY_PREPARATION_ACK)).toBe(false);
  });

  it("backs off exponentially and stops reconnecting once disconnected", () => {
    vi.useFakeTimers();
    const { client, socket } = connected();
    const before = sockets.length;
    socket.emit("close", 1006, Buffer.from(""));
    vi.advanceTimersByTime(999);
    expect(sockets.length).toBe(before);
    vi.advanceTimersByTime(1);
    expect(sockets.length).toBe(before + 1);

    // Second failure waits twice as long: a voice-bot that is down must not be
    // hammered every second by every runtime.
    sockets.at(-1)!.emit("close", 1006, Buffer.from(""));
    vi.advanceTimersByTime(1999);
    expect(sockets.length).toBe(before + 1);
    vi.advanceTimersByTime(1);
    expect(sockets.length).toBe(before + 2);

    client.disconnect();
    sockets.at(-1)!.emit("close", 1006, Buffer.from(""));
    vi.advanceTimersByTime(60_000);
    expect(sockets.length).toBe(before + 2);
  });

  it("keeps backing off when the voice-bot opens the socket and then refuses it", () => {
    vi.useFakeTimers();
    const client = build();
    client.connect();
    const first = sockets.length;
    // Opened, auth sent, refused before auth_ok: twice in a row.
    sockets.at(-1)!.emit("open");
    sockets.at(-1)!.emit("close", 4001, Buffer.from("tunnel authentication failed"));
    vi.advanceTimersByTime(1000);
    expect(sockets.length).toBe(first + 1);
    sockets.at(-1)!.emit("open");
    sockets.at(-1)!.emit("close", 4001, Buffer.from("tunnel authentication failed"));
    vi.advanceTimersByTime(1999);
    expect(sockets.length).toBe(first + 1);
    vi.advanceTimersByTime(1);
    expect(sockets.length).toBe(first + 2);
    client.disconnect();
  });

  it("answers a voice-bot ping with a pong", () => {
    const { socket } = connected();
    socket.sent.length = 0;
    socket.emit("message", JSON.stringify({ type: "ping" }));
    expect(socket.frames()).toEqual([{ type: "pong" }]);
  });

  it("ignores a frame that is not JSON", () => {
    const { client, socket } = connected();
    socket.emit("message", "not json at all");
    expect(client.isConnected()).toBe(true);
  });

  it("ignores a message type it does not know, as a runtime from before `cancel` ignores that one", () => {
    // Version skew: the voice-bot is shared by gateways on other builds, and
    // sends `cancel` to all of them. An older runtime must drop it quietly.
    const { client, socket } = connected();
    socket.sent.length = 0;
    socket.emit("message", JSON.stringify({ type: "from-a-newer-voice-bot", id: "x" }));
    expect(socket.sent).toEqual([]);
    expect(client.isConnected()).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe("health ping", () => {
  it("round-trips and reports the latency", async () => {
    const { client, socket } = connected();
    socket.sent.length = 0;
    const pending = client.ping();
    const sent = socket.frames().at(-1)!;
    expect(sent).toMatchObject({ type: "request", method: "health.ping" });
    socket.emit("message", JSON.stringify({ type: "response", id: sent.id }));
    await expect(pending).resolves.toBeTypeOf("number");
  });

  it("rejects on timeout and stops listening", async () => {
    vi.useFakeTimers();
    const { client, socket } = connected();
    const pending = client.ping(5000);
    const before = socket.listenerCount("message");
    vi.advanceTimersByTime(5000);
    await expect(pending).rejects.toThrow("tunnel ping timed out");
    // The handler is removed, or every timed-out ping leaks one for the life of
    // the socket.
    expect(socket.listenerCount("message")).toBe(before - 1);
  });

  it("refuses to ping a socket that is not open", async () => {
    const client = build();
    await expect(client.ping()).rejects.toThrow("tunnel not connected");
  });
});

describe("control requests", () => {
  it("starts a call, resolving each direction's connection before touching the registry", async () => {
    const session = { sessionKey: "agent:main:v", callId: "c", instanceId: "i" };
    credentials.resolveVoiceCallConnections.mockResolvedValue({
      stt: { provider: "openai", profileId: "stt-1", apiKey: "stt-key", baseUrl: "https://api.openai.com" }, // secret-scan-ok
      tts: { provider: "openai", profileId: "tts-1", apiKey: "tts-key", baseUrl: "https://api.openai.com" }, // secret-scan-ok
    });
    sessions.startVoiceSession.mockReturnValue(session);
    const { socket } = connected();

    const result = await control(socket, "control.start", { sessionKey: "agent:main:v" });

    // Order matters: an invalid provider key must fail as a start error rather
    // than leave voice mode active with no usable call.
    expect(credentials.resolveVoiceCallConnections).toHaveBeenCalledOnce();
    // The call's providers were fixed at its start; each account is still chosen for live calls.
    const onPurpose = { kind: "live-voice", automatic: false, onPurpose: true };
    expect(credentials.resolveVoiceCallConnections).toHaveBeenCalledWith(
      expect.objectContaining({ sttUse: onPurpose, ttsUse: onPurpose }),
    );
    expect(sessions.startVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:v",
        instanceIdRequired: true,
        sttCredentialId: "stt-1",
        ttsCredentialId: "tts-1",
      }),
    );
    expect(sessions.primeVoiceCall).toHaveBeenCalledWith(session);
    expect(sessions.armVoiceSessionPreparationLease).toHaveBeenCalledWith(session);
    expect(result).toMatchObject({ status: 200, body: { ok: true, sessionKey: "agent:main:v" } });
    // The voice-bot gets each direction's key and account, and no endpoint: it builds
    // its own socket URLs to the provider's public hosts.
    expect((result as { body: { runtime: unknown } }).body.runtime).toEqual({
      sttCredentialId: "stt-1",
      sttApiKey: "stt-key",
      ttsCredentialId: "tts-1",
      ttsApiKey: "tts-key",
    });
  });

  it("takes no pause before the caller's turn ends from the voice-bot: the gateway gives it", async () => {
    sessions.startVoiceSession.mockReturnValue({ sessionKey: "k", callId: "c", instanceId: "i" });
    const { socket } = connected();
    await control(socket, "control.start", { sessionKey: "k", turnEndSilenceMs: 50 });
    expect(sessions.startVoiceSession.mock.calls.at(-1)?.[0]).not.toHaveProperty("turnEndSilenceMs");
  });

  it("takes no connection cues from the voice-bot: the gateway gives them, and a reconnect's none", async () => {
    sessions.startVoiceSession.mockReturnValue({ sessionKey: "k", callId: "c", instanceId: "i" });
    const { socket } = connected();
    await control(socket, "control.start", {
      sessionKey: "k",
      connectionCues: ["Hello again."],
      realtimeCues: ["Hello again."],
    });
    const start = sessions.startVoiceSession.mock.calls.at(-1)?.[0];
    expect(start).not.toHaveProperty("connectionCues");
    expect(start).not.toHaveProperty("realtimeCues");
  });

  it("takes neither startedByOrigin nor startedByOperatorId from the voice-bot", async () => {
    sessions.startVoiceSession.mockReturnValue({ sessionKey: "k", callId: "c", instanceId: "i" });
    const { socket } = connected();
    await control(socket, "control.start", {
      sessionKey: "k",
      startedByOrigin: "operator",
      startedByOperatorId: "user-spoof",
    });
    const start = sessions.startVoiceSession.mock.calls.at(-1)?.[0];
    expect(start).not.toHaveProperty("startedByOrigin");
    expect(start).not.toHaveProperty("startedByOperatorId");
  });

  it("starts no phone call from the voice-bot, and passes on any other transport", async () => {
    sessions.startVoiceSession.mockReturnValue({ sessionKey: "k", callId: "c", instanceId: "i" });
    const { socket } = connected();
    await control(socket, "control.start", { sessionKey: "k", transport: " telephony " });
    expect(sessions.startVoiceSession.mock.calls.at(-1)?.[0]).not.toHaveProperty("transport");
    await control(socket, "control.start", { sessionKey: "k", transport: "pipecat" });
    expect(sessions.startVoiceSession.mock.calls.at(-1)?.[0]).toHaveProperty("transport", "pipecat");
  });

  it("leaves a live phone call a phone call, with its phone fields, when the voice-bot starts on it", async () => {
    // The real registry behind the doubled one.
    const registry = await vi.importActual<typeof import("./sessions.js")>("./sessions.js");
    const { readTelephonyCallMetadata } = await import("./telephony/entries.js");
    sessions.startVoiceSession.mockImplementation(registry.startVoiceSession);
    sessions.getVoiceSession.mockImplementation(registry.getVoiceSession);
    const call = { sessionKey: "agent:ada:voice:bot-on-phone", callId: "bot-on-phone" };
    registry.startVoiceSession({
      ...call,
      agentId: "ada",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: { lineId: "line-1", direction: "inbound", provider: "vapi", from: "+15550001111" },
    });
    const { socket } = connected();
    expect(await control(socket, "control.start", { ...call, transport: "pipecat" })).toMatchObject({ status: 200 });
    const after = registry.getVoiceSession(call);
    expect(after?.transport).toBe("telephony");
    expect(readTelephonyCallMetadata(after!)).toMatchObject({ lineId: "line-1", from: "+15550001111" });
    registry.endVoiceSession(call);
  });

  it("joins a live phone call by call id alone without re-priming it", async () => {
    const registry = await vi.importActual<typeof import("./sessions.js")>("./sessions.js");
    const { readTelephonyCallMetadata } = await import("./telephony/entries.js");
    sessions.startVoiceSession.mockImplementation(registry.startVoiceSession);
    sessions.getVoiceSession.mockImplementation(registry.getVoiceSession);
    const call = { sessionKey: "agent:ada:voice:bot-by-call-id", callId: "bot-by-call-id" };
    const live = registry.startVoiceSession({
      ...call,
      agentId: "ada",
      transport: "telephony",
      startedByOrigin: "phone",
      sttProvider: "openai",
      metadata: { lineId: "line-1", direction: "inbound", provider: "vapi", from: "+15550001111" },
    });
    try {
      const { socket } = connected();
      expect(
        await control(socket, "control.start", { callId: call.callId, agentId: "ada", transport: "pipecat" }),
      ).toMatchObject({ status: 200 });
      expect(credentials.resolveVoiceCallConnections).toHaveBeenCalledWith(
        expect.objectContaining({ sttProvider: "openai" }),
      );
      expect(sessions.primeVoiceCall).not.toHaveBeenCalled();
      expect(sessions.armVoiceSessionPreparationLease).not.toHaveBeenCalled();
      const after = registry.getVoiceSession(call);
      if (!after) {
        throw new Error("expected live phone call");
      }
      expect(after).toMatchObject({
        sessionKey: call.sessionKey,
        instanceId: live.instanceId,
        transport: "telephony",
        startedByOrigin: "phone",
      });
      expect(readTelephonyCallMetadata(after)).toMatchObject({ lineId: "line-1", from: "+15550001111" });
    } finally {
      registry.endVoiceSession(call);
      sessions.startVoiceSession.mockReset();
      sessions.getVoiceSession.mockReset();
    }
  });

  it("takes no metadata from the voice-bot: the live call's stays", async () => {
    sessions.startVoiceSession.mockReturnValue({ sessionKey: "k", callId: "c", instanceId: "i" });
    const { socket } = connected();
    await control(socket, "control.start", { sessionKey: "k", metadata: { ownerAuthority: true } });
    expect(sessions.startVoiceSession.mock.calls.at(-1)?.[0]).not.toHaveProperty("metadata");
  });

  it("arms no lease when the voice-bot cannot acknowledge one", async () => {
    sessions.startVoiceSession.mockReturnValue({ sessionKey: "k", callId: "c", instanceId: "i" });
    const { socket } = connected([]);
    await control(socket, "control.start", {});
    expect(sessions.startVoiceSession).toHaveBeenCalledWith(expect.objectContaining({ instanceIdRequired: false }));
    expect(sessions.armVoiceSessionPreparationLease).not.toHaveBeenCalled();
  });

  it("treats a start on a live chat as a reconnect: no second prime", async () => {
    sessions.getVoiceSession.mockReturnValue({ sessionKey: "k", sttProvider: "openai" });
    sessions.startVoiceSession.mockReturnValue({ sessionKey: "k", callId: "c", instanceId: "i" });
    const { socket } = connected();
    await control(socket, "control.start", { sessionKey: "k" });
    expect(sessions.primeVoiceCall).not.toHaveBeenCalled();
    expect(sessions.armVoiceSessionPreparationLease).not.toHaveBeenCalled();
  });

  it("ends the call it just registered when the prime fails", async () => {
    const session = { sessionKey: "k", callId: "c", instanceId: "i" };
    sessions.startVoiceSession.mockReturnValue(session);
    sessions.primeVoiceCall.mockRejectedValue(new Error("prime exploded"));
    const { socket } = connected();

    const result = await control(socket, "control.start", {});

    expect(sessions.endVoiceSession).toHaveBeenCalledWith({
      sessionKey: "k",
      callId: "c",
      instanceId: "i",
    });
    expect(result).toMatchObject({ status: 500, body: { error: "prime exploded" } });
  });

  it("acknowledges a prepared call, and 404s an unknown one", async () => {
    sessions.acknowledgeVoiceSessionPreparation.mockReturnValue({
      sessionKey: "k",
      callId: "c",
      instanceId: "i",
    });
    const { socket } = connected();
    await expect(control(socket, "control.ack", { sessionKey: "k" })).resolves.toMatchObject({
      status: 200,
      body: { ok: true, instanceId: "i" },
    });

    sessions.acknowledgeVoiceSessionPreparation.mockReturnValue(undefined);
    await expect(control(socket, "control.ack", { sessionKey: "k" })).resolves.toMatchObject({
      status: 404,
      body: { error: "voice_session_not_found" },
    });
  });

  it("ends a call and writes the ended marker", async () => {
    const session = { sessionKey: "k", callId: "c", instanceId: "i" };
    sessions.endVoiceSession.mockReturnValue(session);
    const { socket } = connected();
    const result = await control(socket, "control.end", { sessionKey: "k", instance_id: "i" });
    expect(sessions.endVoiceSession).toHaveBeenCalledWith({
      sessionKey: "k",
      callId: undefined,
      instanceId: "i",
    });
    expect(sessions.recordVoiceCallEnded).toHaveBeenCalledWith(session);
    expect(result).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("writes no ended marker for a call it could not find", async () => {
    sessions.endVoiceSession.mockReturnValue(undefined);
    const { socket } = connected();
    const result = await control(socket, "control.end", { sessionKey: "gone" });
    expect(sessions.recordVoiceCallEnded).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 404 });
  });

  it("updates the agent's voice config without storing the agent id in it", async () => {
    const { socket } = connected();
    await control(socket, "control.update-config", { agentId: "support", ttsVoiceId: "rachel" });
    expect(config.setAgentVoiceConfig).toHaveBeenCalledWith("support", { ttsVoiceId: "rachel" }, "/state");
  });

  it("defaults the agent to main when the voice-bot names none", async () => {
    const { socket } = connected();
    await control(socket, "control.update-config", { ttsVoiceId: "alloy" });
    expect(config.setAgentVoiceConfig).toHaveBeenCalledWith("main", { ttsVoiceId: "alloy" }, "/state");
  });

  it("keeps a Fast voice call's language switch on the call, never in the agent's voice config", async () => {
    callLanguage.keepVoiceCallLanguage.mockReturnValue({ status: "kept", language: "fr" });
    const { socket } = connected();
    const result = await control(socket, "control.language", {
      sessionKey: "k",
      callId: "c",
      instance_id: "i",
      language: "fr",
      agentId: "main",
    });
    expect(callLanguage.keepVoiceCallLanguage).toHaveBeenCalledWith({
      sessionKey: "k",
      callId: "c",
      instanceId: "i",
      language: "fr",
    });
    expect(result).toEqual({ status: 200, body: { ok: true, language: "fr" } });
    expect(config.setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("answers a refused language report 409 when the call is not live and 400 when the report is bad", async () => {
    const { socket } = connected();
    callLanguage.keepVoiceCallLanguage.mockReturnValue({
      status: "refused",
      reason: "not_realtime_call",
      detail: "no live Fast voice call for this session",
    });
    await expect(control(socket, "control.language", { sessionKey: "k" })).resolves.toMatchObject({
      status: 409,
      body: { error: "not_realtime_call" },
    });
    callLanguage.keepVoiceCallLanguage.mockReturnValue({
      status: "refused",
      reason: "invalid_report",
      detail: "the language is not a language tag",
    });
    await expect(control(socket, "control.language", { sessionKey: "k" })).resolves.toMatchObject({
      status: 400,
      body: { error: "invalid_report" },
    });
  });

  it("400s an unknown control action and an unknown method family", async () => {
    const { socket } = connected();
    await expect(control(socket, "control.teleport", {})).resolves.toMatchObject({
      status: 400,
      body: { error: "unknown control action: teleport" },
    });
    await expect(control(socket, "sorcery.begin", {})).resolves.toMatchObject({
      status: 400,
      body: { error: "unknown method: sorcery.begin" },
    });
  });
});

describe("LLM proxying", () => {
  it("routes through the voice surface and forwards only Player One wire headers", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { socket } = connected();
      socket.emit(
        "message",
        JSON.stringify({
          type: "request",
          id: "llm-1",
          method: "llm.chat",
          headers: { "x-player-one-session": "s1", cookie: "must-not-travel" },
          body: { stream: false },
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("http://127.0.0.1:18789/v1/chat/completions");
      const headers = init!.headers as Record<string, string>;
      // The routing surface is what puts a live call on the latency-sensitive
      // chain and reverts the route afterwards.
      expect(headers["x-player-one-routing-surface"]).toBe("voice");
      // The runtime token authorises only this runtime's own endpoint; nothing
      // sent back down the tunnel carries it.
      expect(headers.Authorization).toBe("Bearer tok-abc");
      expect(headers["x-player-one-session"]).toBe("s1");
      expect(headers.cookie).toBeUndefined();
      await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(1));
      expect(socket.sent.join("\n")).not.toContain("tok-abc");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("carries the caller's Player One wire headers through, and nothing unrelated", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { socket } = connected();
      socket.emit(
        "message",
        JSON.stringify({
          type: "request",
          id: "llm-2",
          method: "llm.chat",
          headers: {
            "x-player-one-session-key": "agent:main:voice:1",
            "x-player-one-transport": "voice",
            "x-unrelated-header": "must-not-travel",
          },
          body: { stream: false },
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const headers = fetchMock.mock.calls[0][1]!.headers as Record<string, string>;
      expect(headers["x-player-one-session-key"]).toBe("agent:main:voice:1");
      expect(headers["x-player-one-transport"]).toBe("voice");
      expect(headers["x-unrelated-header"]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("forwards an older voice-bot's headers under the names the endpoint reads first (ruling 45)", async () => {
    // Literal on purpose: what a voice-bot from before the rename sends, and
    // what a current one sends beside ours for gateways still on the old build.
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { socket } = connected();
      socket.emit(
        "message",
        JSON.stringify({
          type: "request",
          id: "llm-legacy",
          method: "llm.chat",
          headers: {
            "x-easy-session-key": "agent:main:voice:1",
            "x-openclaw-session-key": "agent:main:voice:1",
            "x-easy-agent-id": "support",
            "x-openclaw-transport": "voice",
            "x-easy-voice-model": "gpt-4o-realtime",
            "x-easy-routing-surface": "api",
          },
          body: { stream: false },
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const headers = fetchMock.mock.calls[0][1]!.headers as Record<string, string>;
      expect(headers["x-player-one-session-key"]).toBe("agent:main:voice:1");
      expect(headers["x-player-one-agent-id"]).toBe("support");
      expect(headers["x-player-one-transport"]).toBe("voice");
      expect(headers["x-player-one-voice-model"]).toBe("gpt-4o-realtime");
      // Ours still wins over a peer's old-spelled surface.
      expect(headers["x-player-one-routing-surface"]).toBe("voice");
      expect(Object.keys(headers).filter((name) => /^x-(easy|openclaw)-/i.test(name))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prefers our spelling when a current voice-bot sends every spelling with different values", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { socket } = connected();
      socket.emit(
        "message",
        JSON.stringify({
          type: "request",
          id: "llm-both",
          method: "llm.chat",
          headers: {
            "x-openclaw-session-key": "older",
            "x-easy-session-key": "old",
            "x-player-one-session-key": "new",
          },
          body: { stream: false },
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const headers = fetchMock.mock.calls[0][1]!.headers as Record<string, string>;
      expect(headers["x-player-one-session-key"]).toBe("new");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps its own auth and routing surface when a peer sends the same names", async () => {
    // Widening the copy filter to the Player One family let a tunnel peer name
    // `x-player-one-routing-surface`; ours is applied last so it still wins.
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { socket } = connected();
      socket.emit(
        "message",
        JSON.stringify({
          type: "request",
          id: "llm-3",
          method: "llm.chat",
          headers: { "x-player-one-routing-surface": "api", authorization: "Bearer forged" },
          body: { stream: false },
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const headers = fetchMock.mock.calls[0][1]!.headers as Record<string, string>;
      expect(headers["x-player-one-routing-surface"]).toBe("voice");
      expect(headers.Authorization).toBe("Bearer tok-abc");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("carries its own request mark, open during the fetch and ended after, in place of a peer's", async () => {
    const { isVoiceTunnelRequestMark, VOICE_TUNNEL_REQUEST_HEADER } = await import("./tunnel-request-marks.js");
    const openDuringFetch: boolean[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init!.headers as Record<string, string>;
      openDuringFetch.push(isVoiceTunnelRequestMark(headers[VOICE_TUNNEL_REQUEST_HEADER]));
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { socket } = connected();
      socket.sent.length = 0;
      socket.emit(
        "message",
        JSON.stringify({
          type: "request",
          id: "llm-mark",
          method: "llm.chat",
          headers: {
            [VOICE_TUNNEL_REQUEST_HEADER]: "peer-chosen",
            "X-Player-One-Voice-Tunnel-Request": "peer-chosen-upper",
            "x-easy-voice-tunnel-request": "peer-chosen-legacy",
          },
          body: { stream: false },
        }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      const headers = fetchMock.mock.calls[0][1]!.headers as Record<string, string>;
      const sent = Object.entries(headers).filter(([name]) => name.toLowerCase() === VOICE_TUNNEL_REQUEST_HEADER);
      expect(sent).toHaveLength(1);
      const mark = sent[0][1];
      expect(mark).not.toMatch(/^peer-chosen/);
      expect(openDuringFetch).toEqual([true]);
      await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));
      await vi.waitFor(() => expect(isVoiceTunnelRequestMark(mark)).toBe(false));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("a reply the caller abandons", () => {
    // On mai on 2026-11-13 the voice-bot cancelled its own model call at a
    // barge-in, but the run went on for 77 s and the caller's next turn waited
    // 75 s behind it. The voice-bot now sends `cancel`; aborting the request's
    // fetch closes the local connection, and the endpoint's disconnect handler
    // aborts the run (openai-http.test.ts, "client disconnect").

    /** A fetch that answers nothing until its signal aborts, keeping each signal by request id. */
    function stubHangingFetch() {
      const signals = new Map<string, AbortSignal>();
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const signal = init!.signal!;
        const { id } = JSON.parse(init!.body as string) as { id: string };
        signals.set(id, signal);
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      return { fetchMock, signals };
    }

    /** A streaming fetch that sends one chunk, then holds the stream open until its signal aborts. */
    function stubStreamingFetch() {
      const signals: AbortSignal[] = [];
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const signal = init!.signal!;
        signals.push(signal);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"x":1}\n\n'));
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      });
      vi.stubGlobal("fetch", fetchMock);
      return { fetchMock, signals };
    }

    function sendModelRequest(socket: FakeSocket, id: string, stream = true) {
      socket.emit("message", JSON.stringify({ type: "request", id, method: "llm.completions", body: { id, stream } }));
    }

    /** Let the proxy's awaits run. */
    async function settle() {
      for (let i = 0; i < 10; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("aborts that request's fetch, and only that one, on the voice-bot's cancel", async () => {
      const { fetchMock, signals } = stubHangingFetch();
      const { socket } = connected();
      sendModelRequest(socket, "llm-a");
      sendModelRequest(socket, "llm-b");
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      socket.sent.length = 0;

      socket.emit("message", JSON.stringify({ type: "cancel", id: "llm-a" }));
      await settle();

      expect(signals.get("llm-a")?.aborted).toBe(true);
      expect(signals.get("llm-b")?.aborted).toBe(false);
      // The expected end of a reply nobody hears: no 500, no error.
      expect(socket.frames()).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("ends a stream cut off mid-reply quietly: no stream_end, no error", async () => {
      const { signals } = stubStreamingFetch();
      const { socket } = connected();
      socket.sent.length = 0;
      sendModelRequest(socket, "llm-s");
      await vi.waitFor(() => expect(socket.frames()).toContainEqual(expect.objectContaining({ type: "stream_chunk" })));

      socket.emit("message", JSON.stringify({ type: "cancel", id: "llm-s" }));
      await settle();

      expect(signals[0]?.aborted).toBe(true);
      expect(socket.frames().map((frame) => frame.type)).toEqual(["stream_chunk"]);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("lets every request in flight finish when the tunnel's socket closes or the tunnel is destroyed", async () => {
      // Only an interruption stops the run (operator, 2026-11-13): a caller
      // who asks for an email and hangs up at once still gets it sent.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { fetchMock, signals } = stubHangingFetch();
      const { client, socket } = connected();
      sendModelRequest(socket, "llm-a");
      sendModelRequest(socket, "llm-b", false);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      socket.readyState = 3;
      socket.emit("close", 1006, Buffer.from("gone"));
      client.disconnect();
      await settle();

      expect(signals.get("llm-a")?.aborted).toBe(false);
      expect(signals.get("llm-b")?.aborted).toBe(false);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("ignores a cancel for an unknown id, and a finished request leaves nothing behind to abort", async () => {
      const signals: AbortSignal[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          signals.push(init!.signal!);
          return new Response("{}", { status: 200 });
        }),
      );
      const { client, socket } = connected();
      socket.sent.length = 0;
      sendModelRequest(socket, "llm-done", false);
      await vi.waitFor(() => expect(socket.frames()).toContainEqual(expect.objectContaining({ type: "response" })));
      socket.sent.length = 0;

      socket.emit("message", JSON.stringify({ type: "cancel", id: "llm-done" }));
      socket.emit("message", JSON.stringify({ type: "cancel", id: "never-sent" }));
      socket.emit("message", JSON.stringify({ type: "cancel" }));
      client.disconnect();
      await settle();

      // The finished request left the in-flight set, so the cancel did not
      // reach its signal.
      expect(signals[0]?.aborted).toBe(false);
      expect(socket.sent).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("still answers a request that fails on its own, not by a cancel, with a 500", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error("connect ECONNREFUSED");
        }),
      );
      const { socket } = connected();
      socket.sent.length = 0;
      sendModelRequest(socket, "llm-fail");
      await vi.waitFor(() => expect(socket.frames()).toContainEqual(expect.objectContaining({ type: "response" })));

      expect(socket.frames().at(-1)).toMatchObject({ type: "response", id: "llm-fail", status: 500 });
      expect(logger.error).toHaveBeenCalledOnce();
    });
  });

  it("targets the gateway port the environment names", async () => {
    const previous = process.env.PLAYER_ONE_GATEWAY_PORT;
    process.env.PLAYER_ONE_GATEWAY_PORT = "19999";
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = build();
      client.connect();
      const socket = sockets.at(-1)!;
      socket.emit("open");
      socket.emit("message", JSON.stringify({ type: "auth_ok", capabilities: [] }));
      socket.emit("message", JSON.stringify({ type: "request", id: "llm-2", method: "llm.chat", body: {} }));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:19999/v1/chat/completions");
    } finally {
      vi.unstubAllGlobals();
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_PORT;
      } else {
        process.env.PLAYER_ONE_GATEWAY_PORT = previous;
      }
    }
  });
});
