import { ChannelType } from "@buape/carbon";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createConnectionMock,
  joinVoiceChannelMock,
  entersStateMock,
  createAudioPlayerMock,
  resolveAgentRouteMock,
  agentCommandMock,
  transcribeAudioFileMock,
  inboundTurn,
  textToSpeechMock,
} = vi.hoisted(() => {
  type EventHandler = (...args: unknown[]) => unknown;
  type MockConnection = {
    destroy: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
    receiver: {
      speaking: {
        on: ReturnType<typeof vi.fn>;
        off: ReturnType<typeof vi.fn>;
      };
      subscribe: ReturnType<typeof vi.fn>;
    };
    handlers: Map<string, EventHandler>;
  };

  const createConnectionMock = (): MockConnection => {
    const handlers = new Map<string, EventHandler>();
    const connection: MockConnection = {
      destroy: vi.fn(),
      subscribe: vi.fn(),
      on: vi.fn((event: string, handler: EventHandler) => {
        handlers.set(event, handler);
      }),
      off: vi.fn(),
      receiver: {
        speaking: {
          on: vi.fn(),
          off: vi.fn(),
        },
        subscribe: vi.fn(() => ({
          on: vi.fn(),
          [Symbol.asyncIterator]: async function* () {},
        })),
      },
      handlers,
    };
    return connection;
  };

  return {
    createConnectionMock,
    joinVoiceChannelMock: vi.fn(() => createConnectionMock()),
    entersStateMock: vi.fn(async (_target?: unknown, _state?: string, _timeoutMs?: number) => {
      return undefined;
    }),
    createAudioPlayerMock: vi.fn(() => ({
      on: vi.fn(),
      off: vi.fn(),
      stop: vi.fn(),
      play: vi.fn(),
      state: { status: "idle" },
    })),
    resolveAgentRouteMock: vi.fn(() => ({ agentId: "agent-1", sessionKey: "discord:g1:c1" })),
    agentCommandMock: vi.fn(
      async (_opts?: unknown, _runtime?: unknown): Promise<{ payloads: Array<{ text?: string }> }> => ({
        payloads: [],
      }),
    ),
    transcribeAudioFileMock: vi.fn(async () => ({ text: "hello from voice" })),
    // The turn entered around a call, while it is entered.
    inboundTurn: { current: undefined as { sessionKey?: string; ctx?: { SenderId?: string } } | undefined },
    textToSpeechMock: vi.fn(async (_params?: unknown) => ({ success: false, error: "not spoken in this test" })),
  };
});

vi.mock("player-one/plugin-sdk/speech-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/speech-runtime")>()),
  textToSpeech: textToSpeechMock,
}));

vi.mock("./sdk-runtime.js", () => ({
  loadDiscordVoiceSdk: () => ({
    AudioPlayerStatus: { Playing: "playing", Idle: "idle" },
    EndBehaviorType: { AfterSilence: "AfterSilence" },
    VoiceConnectionStatus: {
      Ready: "ready",
      Disconnected: "disconnected",
      Destroyed: "destroyed",
      Signalling: "signalling",
      Connecting: "connecting",
    },
    createAudioPlayer: createAudioPlayerMock,
    createAudioResource: vi.fn(),
    entersState: entersStateMock,
    joinVoiceChannel: joinVoiceChannelMock,
  }),
}));

vi.mock("player-one/plugin-sdk/routing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/routing")>();
  return {
    ...actual,
    resolveAgentRoute: resolveAgentRouteMock,
  };
});

vi.mock("player-one/plugin-sdk/agent-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/agent-runtime")>();
  return {
    ...actual,
    agentCommandFromIngress: agentCommandMock,
  };
});

vi.mock("player-one/plugin-sdk/reply-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/reply-runtime")>()),
  withInboundTurnUseScope: async (params: typeof inboundTurn.current, fn: () => Promise<unknown>) => {
    inboundTurn.current = params;
    try {
      return await fn();
    } finally {
      inboundTurn.current = undefined;
    }
  },
}));

vi.mock("player-one/plugin-sdk/media-understanding-runtime", () => ({
  transcribeAudioFile: transcribeAudioFileMock,
}));

let managerModule: typeof import("./manager.js");

/** The owner named as for Discord's text messages. */
const OWNER_NAMED = { commands: { ownerAllowFrom: ["discord:u-owner"] } };

function createClient() {
  return {
    fetchChannel: vi.fn(async (channelId: string) => ({
      id: channelId,
      guildId: "g1",
      type: ChannelType.GuildVoice,
    })),
    getPlugin: vi.fn(() => ({
      getGatewayAdapterCreator: vi.fn(() => vi.fn()),
    })),
    fetchMember: vi.fn(),
    fetchUser: vi.fn(),
  };
}

function createRuntime() {
  return {
    log: vi.fn(),
    error: vi.fn(),
    exit: vi.fn(),
  };
}

describe("DiscordVoiceManager", () => {
  beforeAll(async () => {
    managerModule = await import("./manager.js");
  });

  beforeEach(() => {
    joinVoiceChannelMock.mockReset();
    joinVoiceChannelMock.mockImplementation(() => createConnectionMock());
    entersStateMock.mockReset();
    entersStateMock.mockResolvedValue(undefined);
    createAudioPlayerMock.mockClear();
    resolveAgentRouteMock.mockClear();
    agentCommandMock.mockReset();
    agentCommandMock.mockResolvedValue({ payloads: [] });
    transcribeAudioFileMock.mockReset();
    transcribeAudioFileMock.mockResolvedValue({ text: "hello from voice" });
  });

  const createManager = (
    discordConfig: ConstructorParameters<typeof managerModule.DiscordVoiceManager>[0]["discordConfig"] = {},
    clientOverride?: ReturnType<typeof createClient>,
    cfg: ConstructorParameters<typeof managerModule.DiscordVoiceManager>[0]["cfg"] = {},
  ) =>
    new managerModule.DiscordVoiceManager({
      client: (clientOverride ?? createClient()) as never,
      cfg,
      discordConfig,
      accountId: "default",
      runtime: createRuntime(),
    });

  const expectConnectedStatus = (
    manager: InstanceType<typeof managerModule.DiscordVoiceManager>,
    channelId: string,
  ) => {
    expect(manager.status()).toEqual([
      {
        ok: true,
        message: `connected: guild g1 channel ${channelId}`,
        guildId: "g1",
        channelId,
      },
    ]);
  };

  const emitDecryptFailure = (manager: InstanceType<typeof managerModule.DiscordVoiceManager>) => {
    const entry = (manager as unknown as { sessions: Map<string, unknown> }).sessions.get("g1");
    expect(entry).toBeDefined();
    (manager as unknown as { handleReceiveError: (e: unknown, err: unknown) => void }).handleReceiveError(
      entry,
      new Error("Failed to decrypt: DecryptionFailed(UnencryptedWhenPassthroughDisabled)"),
    );
  };

  type ProcessSegmentInvoker = {
    processSegment: (params: {
      entry: unknown;
      wavPath: string;
      userId: string;
      durationSeconds: number;
    }) => Promise<void>;
  };

  const processVoiceSegment = async (manager: InstanceType<typeof managerModule.DiscordVoiceManager>, userId: string) =>
    await (manager as unknown as ProcessSegmentInvoker).processSegment({
      entry: {
        guildId: "g1",
        channelId: "c1",
        route: { sessionKey: "discord:g1:c1", agentId: "agent-1" },
      },
      wavPath: "/tmp/test.wav",
      userId,
      durationSeconds: 1.2,
    });

  it("keeps the new session when an old disconnected handler fires", async () => {
    const oldConnection = createConnectionMock();
    const newConnection = createConnectionMock();
    joinVoiceChannelMock.mockReturnValueOnce(oldConnection).mockReturnValueOnce(newConnection);
    entersStateMock.mockImplementation(async (target: unknown, status?: string) => {
      if (target === oldConnection && (status === "signalling" || status === "connecting")) {
        throw new Error("old disconnected");
      }
      return undefined;
    });

    const manager = createManager();

    await manager.join({ guildId: "g1", channelId: "1001" });
    await manager.join({ guildId: "g1", channelId: "1002" });

    const oldDisconnected = oldConnection.handlers.get("disconnected");
    expect(oldDisconnected).toBeTypeOf("function");
    await oldDisconnected?.();

    expectConnectedStatus(manager, "1002");
  });

  it("keeps the new session when an old destroyed handler fires", async () => {
    const oldConnection = createConnectionMock();
    const newConnection = createConnectionMock();
    joinVoiceChannelMock.mockReturnValueOnce(oldConnection).mockReturnValueOnce(newConnection);

    const manager = createManager();

    await manager.join({ guildId: "g1", channelId: "1001" });
    await manager.join({ guildId: "g1", channelId: "1002" });

    const oldDestroyed = oldConnection.handlers.get("destroyed");
    expect(oldDestroyed).toBeTypeOf("function");
    oldDestroyed?.();

    expectConnectedStatus(manager, "1002");
  });

  it("removes voice listeners on leave", async () => {
    const connection = createConnectionMock();
    joinVoiceChannelMock.mockReturnValueOnce(connection);
    const manager = createManager();

    await manager.join({ guildId: "g1", channelId: "1001" });
    await manager.leave({ guildId: "g1" });

    const player = createAudioPlayerMock.mock.results[0]?.value;
    expect(connection.receiver.speaking.off).toHaveBeenCalledWith("start", expect.any(Function));
    expect(connection.off).toHaveBeenCalledWith("disconnected", expect.any(Function));
    expect(connection.off).toHaveBeenCalledWith("destroyed", expect.any(Function));
    expect(player.off).toHaveBeenCalledWith("error", expect.any(Function));
  });

  it("passes DAVE options to joinVoiceChannel", async () => {
    const manager = createManager({
      voice: {
        daveEncryption: false,
        decryptionFailureTolerance: 8,
      },
    });

    await manager.join({ guildId: "g1", channelId: "1001" });

    expect(joinVoiceChannelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        daveEncryption: false,
        decryptionFailureTolerance: 8,
      }),
    );
  });

  it("attempts rejoin after repeated decrypt failures", async () => {
    const manager = createManager();

    await manager.join({ guildId: "g1", channelId: "1001" });

    emitDecryptFailure(manager);
    emitDecryptFailure(manager);
    emitDecryptFailure(manager);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(joinVoiceChannelMock).toHaveBeenCalledTimes(2);
  });

  it("transcribes a segment in the turn of the voice channel's own chat, so that chat's account pool decides", async () => {
    let turn: typeof inboundTurn.current;
    transcribeAudioFileMock.mockImplementation(async () => {
      turn = inboundTurn.current;
      return { text: "hello from voice" };
    });
    await processVoiceSegment(createManager(), "u-guest");

    expect(turn).toMatchObject({ sessionKey: "discord:g1:c1", ctx: { SenderId: "u-guest" } });
  });

  it("passes senderIsOwner=true for a speaker commands.ownerAllowFrom names", async () => {
    const client = createClient();
    client.fetchMember.mockResolvedValue({
      nickname: "Owner Nick",
      user: {
        id: "u-owner",
        username: "owner",
        globalName: "Owner",
        discriminator: "1234",
      },
    });
    const manager = createManager({}, client, OWNER_NAMED);
    await processVoiceSegment(manager, "u-owner");

    const commandArgs = agentCommandMock.mock.calls.at(-1)?.[0] as
      | { senderIsOwner?: boolean; replyIsSpoken?: boolean }
      | undefined;
    // A notice for the chat is never read aloud.
    expect(commandArgs?.replyIsSpoken).toBe(true);
    expect(commandArgs?.senderIsOwner).toBe(true);
  });

  it("passes senderIsOwner=false for non-owner voice speakers", async () => {
    const client = createClient();
    client.fetchMember.mockResolvedValue({
      nickname: "Guest Nick",
      user: {
        id: "u-guest",
        username: "guest",
        globalName: "Guest",
        discriminator: "4321",
      },
    });
    const manager = createManager({}, client, OWNER_NAMED);
    await processVoiceSegment(manager, "u-guest");

    const commandArgs = agentCommandMock.mock.calls.at(-1)?.[0] as
      | { senderIsOwner?: boolean; replyIsSpoken?: boolean; parseInlineDirectives?: boolean }
      | undefined;
    expect(commandArgs?.senderIsOwner).toBe(false);
    expect(commandArgs?.replyIsSpoken).toBe(true);
    expect(commandArgs?.parseInlineDirectives).toBe(false);
  });

  it.each([
    ["is on the direct-message allow list", ["discord:u-guest"]],
    ["may write because direct messages are open to everyone", ["*"]],
  ])("passes senderIsOwner=false for a speaker who only %s", async (_label, allowFrom) => {
    await processVoiceSegment(createManager({ allowFrom }, undefined, OWNER_NAMED), "u-guest");

    expect(agentCommandMock).toHaveBeenCalledTimes(1);
    expect(agentCommandMock.mock.calls[0]?.[0]).toMatchObject({ senderIsOwner: false });
  });

  it("answers an owner who is only on the direct-message allow list, and speaks the reply", async () => {
    textToSpeechMock.mockClear();
    agentCommandMock.mockResolvedValue({ payloads: [{ text: "a reply to speak" }] });
    const manager = createManager({ allowFrom: ["discord:u-owner"] });

    expect((await manager.join({ guildId: "g1", channelId: "1001" })).ok).toBe(true);
    await processVoiceSegment(manager, "u-owner");

    expect(agentCommandMock.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining("hello from voice"),
      senderIsOwner: false,
    });
    expect(textToSpeechMock).toHaveBeenCalledTimes(1);
  });

  it("disables inline directive parsing on voice ingress turns", async () => {
    transcribeAudioFileMock.mockResolvedValueOnce({ text: "/model openai/gpt-5@acct hello" });
    const manager = createManager({ allowFrom: ["discord:u-owner"] });
    await processVoiceSegment(manager, "u-owner");

    const commandArgs = agentCommandMock.mock.calls.at(-1)?.[0] as
      | { parseInlineDirectives?: boolean; allowModelOverride?: boolean }
      | undefined;
    expect(commandArgs?.parseInlineDirectives).toBe(false);
    expect(commandArgs?.allowModelOverride).toBe(false);
  });

  // T-1207: the reply is spoken by the turn the run read (`onTurnUseContext`), never a second read: an outside turn's
  // voice account off for other people never speaks it, and an inside one is served as before.
  it.each([
    ["inside", { outside: false, unattended: false }],
    ["outside", { outside: true, unattended: false }],
  ])("speaks the reply by the turn the run read (%s)", async (_label, turn) => {
    textToSpeechMock.mockClear();
    agentCommandMock.mockImplementation(async (opts?: unknown, _runtime?: unknown) => {
      (opts as { onTurnUseContext?: (context: unknown) => void }).onTurnUseContext?.(turn);
      return { payloads: [{ text: "a reply to speak" }] };
    });
    const manager = createManager({ allowFrom: ["discord:u-owner"] });
    await processVoiceSegment(manager, "u-owner");

    expect(textToSpeechMock).toHaveBeenCalledTimes(1);
    expect((textToSpeechMock.mock.calls[0]?.[0] as { turnContext?: unknown }).turnContext).toEqual(turn);
  });

  it("speaks a reply whose run never read its turn as an unknown turn (no context: outside at the seam)", async () => {
    textToSpeechMock.mockClear();
    agentCommandMock.mockResolvedValue({ payloads: [{ text: "a reply to speak" }] });
    const manager = createManager({ allowFrom: ["discord:u-owner"] });
    await processVoiceSegment(manager, "u-owner");

    expect(textToSpeechMock).toHaveBeenCalledTimes(1);
    expect((textToSpeechMock.mock.calls[0]?.[0] as { turnContext?: unknown }).turnContext).toBeUndefined();
  });

  it("reuses speaker context cache for repeated segments from the same speaker", async () => {
    const client = createClient();
    client.fetchMember.mockResolvedValue({
      nickname: "Cached Speaker",
      user: {
        id: "u-cache",
        username: "cache",
        globalName: "Cache",
        discriminator: "1111",
      },
    });
    const manager = createManager({ allowFrom: ["discord:u-cache"] }, client);
    const runSegment = async () => await processVoiceSegment(manager, "u-cache");

    await runSegment();
    await runSegment();

    expect(client.fetchMember).toHaveBeenCalledTimes(1);
  });
});
