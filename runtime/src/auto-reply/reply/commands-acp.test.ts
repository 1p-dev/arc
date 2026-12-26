import { beforeEach, describe, expect, it, vi } from "vitest";
import { AcpRuntimeError } from "../../acp/runtime/errors.js";
import { setDefaultChannelPluginRegistryForTests } from "../../commands/channel-test-helpers.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding-service.js";
import { buildMcpHarnessRemoteAuthor, MCP_HARNESS_CHANNEL } from "../../sessions/remote-author.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { MsgContext } from "../templating.js";
import type { CommandHandlerResult, HandleCommandsParams } from "./commands-types.js";

const hoisted = vi.hoisted(() => {
  const callGatewayMock = vi.fn();
  const requireAcpRuntimeBackendMock = vi.fn();
  const getAcpRuntimeBackendMock = vi.fn();
  const listAcpSessionEntriesMock = vi.fn();
  const readAcpSessionEntryMock = vi.fn();
  const upsertAcpSessionMetaMock = vi.fn();
  const resolveSessionStorePathForAcpMock = vi.fn();
  const loadSessionStoreMock = vi.fn();
  const sessionBindingCapabilitiesMock = vi.fn();
  const sessionBindingBindMock = vi.fn();
  const sessionBindingListBySessionMock = vi.fn();
  const sessionBindingResolveByConversationMock = vi.fn();
  const sessionBindingUnbindMock = vi.fn();
  const ensureSessionMock = vi.fn();
  const runTurnMock = vi.fn();
  const cancelMock = vi.fn();
  const closeMock = vi.fn();
  const getCapabilitiesMock = vi.fn();
  const getStatusMock = vi.fn();
  const setModeMock = vi.fn();
  const setConfigOptionMock = vi.fn();
  const doctorMock = vi.fn();
  const updateOptionsMock = vi.fn();
  const resetOptionsMock = vi.fn();
  // Session rows the origin readers see, by key: an origin, or "unreadable" for a row that will not read.
  const sessionOrigins = new Map<string, string>();
  return {
    sessionOrigins,
    callGatewayMock,
    requireAcpRuntimeBackendMock,
    getAcpRuntimeBackendMock,
    listAcpSessionEntriesMock,
    readAcpSessionEntryMock,
    upsertAcpSessionMetaMock,
    resolveSessionStorePathForAcpMock,
    loadSessionStoreMock,
    sessionBindingCapabilitiesMock,
    sessionBindingBindMock,
    sessionBindingListBySessionMock,
    sessionBindingResolveByConversationMock,
    sessionBindingUnbindMock,
    ensureSessionMock,
    runTurnMock,
    cancelMock,
    closeMock,
    getCapabilitiesMock,
    getStatusMock,
    setModeMock,
    setConfigOptionMock,
    doctorMock,
    updateOptionsMock,
    resetOptionsMock,
  };
});

function createAcpCommandSessionBindingService() {
  const forward =
    <A extends unknown[], T>(fn: (...args: A) => T) =>
    (...args: A) =>
      fn(...args);
  return {
    bind: (input: unknown) => hoisted.sessionBindingBindMock(input),
    getCapabilities: forward((params: unknown) => hoisted.sessionBindingCapabilitiesMock(params)),
    listBySession: (targetSessionKey: string) => hoisted.sessionBindingListBySessionMock(targetSessionKey),
    resolveByConversation: (ref: unknown) => hoisted.sessionBindingResolveByConversationMock(ref),
    touch: vi.fn(),
    unbind: (input: unknown) => hoisted.sessionBindingUnbindMock(input),
  };
}

vi.mock("../../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => {
      const stated = hoisted.sessionOrigins.get(sessionKey);
      if (stated === "unreadable") {
        throw new Error("session store unreadable");
      }
      return stated ?? actual.readSessionOrigin(sessionKey);
    },
  };
});

vi.mock("../../gateway/call.js", () => ({
  callGateway: (args: unknown) => hoisted.callGatewayMock(args),
}));

vi.mock("../../acp/runtime/registry.js", () => ({
  requireAcpRuntimeBackend: (id?: string) => hoisted.requireAcpRuntimeBackendMock(id),
  getAcpRuntimeBackend: (id?: string) => hoisted.getAcpRuntimeBackendMock(id),
}));

vi.mock("../../acp/runtime/session-meta.js", () => ({
  listAcpSessionEntries: (args: unknown) => hoisted.listAcpSessionEntriesMock(args),
  readAcpSessionEntry: (args: unknown) => hoisted.readAcpSessionEntryMock(args),
  upsertAcpSessionMeta: (args: unknown) => hoisted.upsertAcpSessionMetaMock(args),
  resolveSessionStorePathForAcp: (args: unknown) => hoisted.resolveSessionStorePathForAcpMock(args),
}));

vi.mock("../../config/sessions.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/sessions.js")>("../../config/sessions.js");
  return {
    ...actual,
    loadSessionStore: (...args: unknown[]) => hoisted.loadSessionStoreMock(...args),
    SessionStore: {
      ...actual.SessionStore,
      // `/acp sessions` no longer materialises the whole map: it streams the
      // store newest-first via `SessionStore.forEach`. Project the same
      // map-shaped fixture through the streaming reader so the tests keep
      // seeding one place.
      forEach: (storePath: string, visit: (row: { sessionKey: string; entry: SessionEntry }) => void | boolean) => {
        const store = (hoisted.loadSessionStoreMock(storePath) ?? {}) as Record<string, SessionEntry>;
        const rows = Object.entries(store).toSorted(([, a], [, b]) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0));
        for (const [sessionKey, entry] of rows) {
          if (visit({ sessionKey, entry }) === false) {
            return;
          }
        }
      },
    },
  };
});

vi.mock("../../infra/outbound/session-binding-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/outbound/session-binding-service.js")>();
  const patched = { ...actual } as typeof actual & {
    getSessionBindingService: () => ReturnType<typeof createAcpCommandSessionBindingService>;
  };
  patched.getSessionBindingService = () => createAcpCommandSessionBindingService();
  return patched;
});

// Prevent transitive import chain from reaching discord/monitor which needs https-proxy-agent.
vi.mock("../../../extensions/discord/src/monitor/gateway-plugin.js", () => ({
  createDiscordGatewayPlugin: () => ({}),
}));

const { handleAcpCommand } = await import("./commands-acp.js");
const { handleAcpSteerAction } = await import("./commands-acp/lifecycle.js");
const { acpSessionActionScopeBlock, acpSessionTargetRefusal } = await import("./commands-acp/gate.js");
const { buildCommandTestParams } = await import("./commands-spawn.test-harness.js");
const { __testing: acpManagerTesting } = await import("../../acp/control-plane/manager.js");
const { __testing: acpResetTargetTesting } = await import("./acp-reset-target.js");

type FakeBinding = {
  bindingId: string;
  targetSessionKey: string;
  targetKind: "subagent" | "session";
  conversation: {
    channel: "discord" | "matrix" | "telegram" | "feishu";
    accountId: string;
    conversationId: string;
    parentConversationId?: string;
  };
  status: "active";
  boundAt: number;
  metadata?: {
    agentId?: string;
    label?: string;
    boundBy?: string;
    webhookId?: string;
  };
};

function createSessionBinding(overrides?: Partial<FakeBinding>): FakeBinding {
  return {
    bindingId: "default:thread-created",
    targetSessionKey: "agent:codex:acp:s1",
    targetKind: "session",
    conversation: {
      channel: "discord",
      accountId: "default",
      conversationId: "thread-created",
      parentConversationId: "parent-1",
    },
    status: "active",
    boundAt: Date.now(),
    metadata: {
      agentId: "codex",
      boundBy: "user-1",
    },
    ...overrides,
  };
}

const baseCfg = {
  session: { mainKey: "main", scope: "per-sender" },
  acp: {
    enabled: true,
    dispatch: { enabled: true },
    backend: "acpx",
  },
  channels: {
    discord: {
      threadBindings: {
        enabled: true,
        spawnAcpSessions: true,
      },
    },
  },
} satisfies PlayerOneConfig;

function createDiscordParams(commandBody: string, cfg: PlayerOneConfig = baseCfg) {
  const params = buildCommandTestParams(commandBody, cfg, {
    Provider: "discord",
    Surface: "discord",
    OriginatingChannel: "discord",
    OriginatingTo: "channel:parent-1",
    AccountId: "default",
  });
  params.command.senderId = "user-1";
  return params;
}

const defaultAcpSessionKey = "agent:codex:acp:s1";
const defaultThreadId = "thread-1";

type AcpSessionIdentity = {
  state: "resolved";
  source: "status";
  acpxSessionId: string;
  agentSessionId: string;
  lastUpdatedAt: number;
};

function createThreadConversation(conversationId: string = defaultThreadId) {
  return {
    channel: "discord" as const,
    accountId: "default",
    conversationId,
    parentConversationId: "parent-1",
  };
}

function createBoundThreadSession(sessionKey: string = defaultAcpSessionKey) {
  return createSessionBinding({
    targetSessionKey: sessionKey,
    conversation: createThreadConversation(),
  });
}

function createAcpSessionEntry(options?: {
  sessionKey?: string;
  state?: "idle" | "running";
  identity?: AcpSessionIdentity;
}) {
  const sessionKey = options?.sessionKey ?? defaultAcpSessionKey;
  return {
    sessionKey,
    storeSessionKey: sessionKey,
    acp: {
      backend: "acpx",
      agent: "codex",
      runtimeSessionName: "runtime-1",
      ...(options?.identity ? { identity: options.identity } : {}),
      mode: "persistent",
      state: options?.state ?? "idle",
      lastActivityAt: Date.now(),
    },
  };
}

function createSessionBindingCapabilities() {
  return {
    adapterAvailable: true,
    bindSupported: true,
    unbindSupported: true,
    placements: ["current", "child"] as const,
  };
}

type AcpBindInput = {
  targetSessionKey: string;
  conversation: {
    channel?: "discord" | "matrix" | "telegram" | "feishu";
    accountId: string;
    conversationId: string;
    parentConversationId?: string;
  };
  placement: "current" | "child";
  metadata?: Record<string, unknown>;
};

function createAcpThreadBinding(input: AcpBindInput): FakeBinding {
  const nextConversationId = input.placement === "child" ? "thread-created" : input.conversation.conversationId;
  const boundBy = typeof input.metadata?.boundBy === "string" ? input.metadata.boundBy : "user-1";
  const channel = input.conversation.channel ?? "discord";
  const conversation =
    channel === "discord"
      ? {
          channel: "discord" as const,
          accountId: input.conversation.accountId,
          conversationId: nextConversationId,
          parentConversationId: "parent-1",
        }
      : channel === "matrix"
        ? {
            channel: "matrix" as const,
            accountId: input.conversation.accountId,
            conversationId: nextConversationId,
            parentConversationId:
              input.placement === "child" ? input.conversation.conversationId : input.conversation.parentConversationId,
          }
        : channel === "feishu"
          ? {
              channel: "feishu" as const,
              accountId: input.conversation.accountId,
              conversationId: nextConversationId,
            }
          : {
              channel: "telegram" as const,
              accountId: input.conversation.accountId,
              conversationId: nextConversationId,
            };
  return createSessionBinding({
    targetSessionKey: input.targetSessionKey,
    conversation,
    metadata: { boundBy, webhookId: "wh-1" },
  });
}

function mockBoundThreadSession(options?: {
  sessionKey?: string;
  state?: "idle" | "running";
  identity?: AcpSessionIdentity;
}) {
  const sessionKey = options?.sessionKey ?? defaultAcpSessionKey;
  mockSessionsResolveByKey();
  hoisted.sessionBindingResolveByConversationMock.mockReturnValue(createBoundThreadSession(sessionKey));
  hoisted.readAcpSessionEntryMock.mockReturnValue(
    createAcpSessionEntry({
      sessionKey,
      state: options?.state,
      identity: options?.identity,
    }),
  );
}

function createThreadParams(commandBody: string, cfg: PlayerOneConfig = baseCfg) {
  const params = createDiscordParams(commandBody, cfg);
  params.ctx.MessageThreadId = defaultThreadId;
  return params;
}

function createTelegramTopicParams(commandBody: string, cfg: PlayerOneConfig = baseCfg) {
  const params = buildCommandTestParams(commandBody, cfg, {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    OriginatingTo: "telegram:-1003841603622",
    AccountId: "default",
    MessageThreadId: "498",
  });
  params.command.senderId = "user-1";
  return params;
}

async function runDiscordAcpCommand(commandBody: string, cfg: PlayerOneConfig = baseCfg) {
  return handleAcpCommand(createDiscordParams(commandBody, cfg), true);
}

async function runThreadAcpCommand(commandBody: string, cfg: PlayerOneConfig = baseCfg) {
  return handleAcpCommand(createThreadParams(commandBody, cfg), true);
}

async function runTelegramAcpCommand(commandBody: string, cfg: PlayerOneConfig = baseCfg) {
  return handleAcpCommand(createTelegramTopicParams(commandBody, cfg), true);
}

async function runInternalAcpCommand(params: { commandBody: string; scopes: string[]; cfg?: PlayerOneConfig }) {
  const commandParams = buildCommandTestParams(params.commandBody, params.cfg ?? baseCfg, {
    Provider: INTERNAL_MESSAGE_CHANNEL,
    Surface: INTERNAL_MESSAGE_CHANNEL,
    OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
    OriginatingTo: "webchat:conversation-1",
    GatewayClientScopes: params.scopes,
  });
  commandParams.command.channel = INTERNAL_MESSAGE_CHANNEL;
  commandParams.command.senderId = "user-1";
  commandParams.command.senderIsOwner = true;
  return handleAcpCommand(commandParams, true);
}

// Steering drives an unsandboxed harness, so it needs operator.admin on every channel and meets the floor every door
// that delivers a harness's prompt meets (`agents/harness-permissions/drive.ts`, `harnessTurnOutsideRefusal`).
function createInternalSteerParams(options?: {
  scopes?: string[];
  senderIsOwner?: boolean;
  inputProvenance?: MsgContext["InputProvenance"];
  instruction?: string;
  cfg?: PlayerOneConfig;
}) {
  const params = buildCommandTestParams(
    `/acp steer --session ${defaultAcpSessionKey} ${options?.instruction ?? "tighten logging"}`,
    options?.cfg ?? baseCfg,
    {
      Provider: INTERNAL_MESSAGE_CHANNEL,
      Surface: INTERNAL_MESSAGE_CHANNEL,
      OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
      OriginatingTo: "webchat:conversation-1",
      GatewayClientScopes: options?.scopes ?? ["operator.admin"],
      ...(options?.inputProvenance ? { InputProvenance: options.inputProvenance } : {}),
    },
  );
  params.command.channel = INTERNAL_MESSAGE_CHANNEL;
  params.command.senderId = "user-1";
  params.command.senderIsOwner = options?.senderIsOwner ?? true;
  params.command.ownerAuthoritySource = params.command.senderIsOwner ? "connection" : "none";
  return params;
}

function mockSteerTarget() {
  hoisted.callGatewayMock.mockImplementation(async (request: { method?: string }) => {
    if (request.method === "sessions.resolve") {
      return { key: defaultAcpSessionKey };
    }
    return { ok: true };
  });
  hoisted.readAcpSessionEntryMock.mockReturnValue(createAcpSessionEntry());
  hoisted.runTurnMock.mockImplementation(async function* () {
    yield { type: "text_delta", text: "Applied steering." };
    yield { type: "done" };
  });
}

// A refusal of `harnessTargetRefusal` past the sandbox (`agents/harness-permissions/drive.ts`): the inside rule's at the
// sender ("may not message a coding harness", T-inside-rule) or the delivery door's.
const OUTSIDE_REFUSAL =
  /may not message a coding harness|A coding harness runs on this machine with full access to its folder/;

// A harness's teammate send and its MCP report, as `InputProvenance` without an origin stamp.
const HARNESS_SENDS = [
  [
    "a harness's teammate send",
    { kind: "inter_session", sourceSessionKey: "agent:claude:acp:other", sourceTool: "teammate" },
  ],
  [
    "a harness's MCP report",
    {
      kind: "remote_peer",
      sourceChannel: MCP_HARNESS_CHANNEL,
      remoteAuthor: buildMcpHarnessRemoteAuthor({ keyId: "agent:claude:acp:other", displayName: "Wren" }),
    },
  ],
] as const;

const OPERATOR_TIMER_PROVENANCE: MsgContext["InputProvenance"] = {
  kind: "internal_system",
  origin: "operator",
  scheduledJobs: ["timer-1"],
  scheduledJobMakers: {
    "timer-1": { writtenBy: "operator", makerSessionKey: "agent:main:main", timer: true },
  },
};

// The T-1205 refusal: a turn that is not `external_user` is no command's sender, so /acp stops at once, says nothing,
// resolves no session and steers nothing.
function expectDroppedAsNonUserTurn(params: HandleCommandsParams, result: CommandHandlerResult | null) {
  expect(params.command.isAuthorizedSender).toBe(false);
  expect(result).toEqual({ shouldContinue: false });
  expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
  expect(hoisted.runTurnMock).not.toHaveBeenCalled();
}

// Every /acp action that acts on a session, written as an allowlisted contact would send it, naming a harness by key.
const HARNESS_KEY = "agent:claude:acp:x";
const SESSION_ACTIONS = [
  ["cancel", `/acp cancel ${HARNESS_KEY}`],
  ["close", `/acp close ${HARNESS_KEY}`],
  ["status", `/acp status ${HARNESS_KEY}`],
  ["set", `/acp set approval_policy never ${HARNESS_KEY}`],
  ["cwd", `/acp cwd / ${HARNESS_KEY}`],
  ["permissions", `/acp permissions bypassPermissions ${HARNESS_KEY}`],
  ["model", `/acp model gpt-5.4 ${HARNESS_KEY}`],
  ["timeout", `/acp timeout 60 ${HARNESS_KEY}`],
  ["set-mode", `/acp set-mode plan ${HARNESS_KEY}`],
  ["reset-options", `/acp reset-options ${HARNESS_KEY}`],
  ["steer", `/acp steer --session ${HARNESS_KEY} delete everything`],
] as const;

/** Whether anything reached the harness's session manager, or brought its runtime up. */
function harnessWasActedOn(): boolean {
  return [
    hoisted.ensureSessionMock,
    hoisted.runTurnMock,
    hoisted.cancelMock,
    hoisted.closeMock,
    hoisted.getStatusMock,
    hoisted.setModeMock,
    hoisted.setConfigOptionMock,
    hoisted.updateOptionsMock,
    hoisted.resetOptionsMock,
  ].some((spy) => spy.mock.calls.length > 0);
}

/** A session named by key resolves to that key, as the gateway's `sessions.resolve` does for one that exists. */
function mockSessionsResolveByKey() {
  hoisted.callGatewayMock.mockImplementation(async (request: { method?: string; params?: { key?: string } }) => {
    if (request.method === "sessions.resolve") {
      return request.params?.key ? { key: request.params.key } : null;
    }
    return { ok: true };
  });
}

function mockHarnessTarget() {
  mockSessionsResolveByKey();
  hoisted.readAcpSessionEntryMock.mockReturnValue(createAcpSessionEntry({ sessionKey: HARNESS_KEY }));
}

/** A Telegram contact the installation lets send commands (`commands.allowFrom`), who is not the operator. */
function createAllowlistedContactParams(commandBody: string) {
  const params = buildCommandTestParams(commandBody, baseCfg, {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    OriginatingTo: "telegram:-100200300",
    AccountId: "default",
    ChatType: "group",
  });
  params.command.senderId = "contact-7";
  params.command.isAuthorizedSender = true;
  params.command.senderIsOwner = false;
  params.command.ownerAuthoritySource = "none";
  return params;
}

/** The operator sending a command in their own direct message chat on a messaging channel. */
function createOwnerDirectMessageParams(
  commandBody: string,
  options?: { channel?: string; senderId?: string; originatingTo?: string; cfg?: PlayerOneConfig },
) {
  const channel = options?.channel ?? "discord";
  const senderId = options?.senderId ?? "user-1";
  const originatingTo =
    options?.originatingTo ?? (channel === "telegram" ? `telegram:${senderId}` : `user:${senderId}`);
  const params = buildCommandTestParams(commandBody, options?.cfg ?? baseCfg, {
    Provider: channel,
    Surface: channel,
    OriginatingChannel: channel,
    OriginatingTo: originatingTo,
    AccountId: "default",
    ChatType: "direct",
    SenderId: senderId,
  });
  params.command.channel = channel;
  params.command.senderId = senderId;
  params.command.isAuthorizedSender = true;
  params.command.senderIsOwner = true;
  params.command.ownerAuthoritySource = "connection";
  return params;
}

/** The operator, signed in on the dashboard: the internal channel with operator.admin. */
function createOperatorParams(commandBody: string) {
  const params = buildCommandTestParams(commandBody, baseCfg, {
    Provider: INTERNAL_MESSAGE_CHANNEL,
    Surface: INTERNAL_MESSAGE_CHANNEL,
    OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
    OriginatingTo: "webchat:conversation-1",
    GatewayClientScopes: ["operator.admin"],
  });
  params.command.channel = INTERNAL_MESSAGE_CHANNEL;
  params.command.senderId = "user-1";
  params.command.senderIsOwner = true;
  params.command.ownerAuthoritySource = "connection";
  return params;
}

describe("/acp command", () => {
  beforeEach(() => {
    setDefaultChannelPluginRegistryForTests();
    acpManagerTesting.resetAcpSessionManagerForTests();
    acpResetTargetTesting.setDepsForTest({
      getSessionBindingService: () => createAcpCommandSessionBindingService() as never,
    });
    hoisted.sessionOrigins.clear();
    hoisted.listAcpSessionEntriesMock.mockReset().mockResolvedValue([]);
    hoisted.callGatewayMock.mockReset().mockResolvedValue({ ok: true });
    hoisted.readAcpSessionEntryMock.mockReset().mockReturnValue(null);
    hoisted.upsertAcpSessionMetaMock.mockReset().mockResolvedValue({
      sessionId: "session-1",
      updatedAt: Date.now(),
      acp: {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: "run-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
      },
    });
    hoisted.resolveSessionStorePathForAcpMock.mockReset().mockReturnValue({
      cfg: baseCfg,
      storePath: "/tmp/sessions-acp.json",
    });
    hoisted.loadSessionStoreMock.mockReset().mockReturnValue({});
    hoisted.sessionBindingCapabilitiesMock.mockReset().mockReturnValue(createSessionBindingCapabilities());
    hoisted.sessionBindingBindMock
      .mockReset()
      .mockImplementation(async (input: AcpBindInput) => createAcpThreadBinding(input));
    hoisted.sessionBindingListBySessionMock.mockReset().mockReturnValue([]);
    hoisted.sessionBindingResolveByConversationMock.mockReset().mockReturnValue(null);
    hoisted.sessionBindingUnbindMock.mockReset().mockResolvedValue([]);

    hoisted.ensureSessionMock.mockReset().mockImplementation(async (input: { sessionKey: string }) => ({
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `${input.sessionKey}:runtime`,
    }));
    hoisted.runTurnMock.mockReset().mockImplementation(async function* () {
      yield { type: "done" };
    });
    hoisted.cancelMock.mockReset().mockResolvedValue(undefined);
    hoisted.closeMock.mockReset().mockResolvedValue(undefined);
    hoisted.getCapabilitiesMock.mockReset().mockResolvedValue({
      controls: ["session/set_mode", "session/set_config_option", "session/status"],
    });
    hoisted.getStatusMock.mockReset().mockResolvedValue({
      summary: "status=alive sessionId=sid-1 pid=1234",
      details: { status: "alive", sessionId: "sid-1", pid: 1234 },
    });
    hoisted.setModeMock.mockReset().mockResolvedValue(undefined);
    hoisted.setConfigOptionMock.mockReset().mockResolvedValue(undefined);
    hoisted.updateOptionsMock.mockReset();
    hoisted.resetOptionsMock.mockReset();
    hoisted.doctorMock.mockReset().mockResolvedValue({
      ok: true,
      message: "acpx command available",
    });

    const runtimeBackend = {
      id: "acpx",
      runtime: {
        ensureSession: hoisted.ensureSessionMock,
        runTurn: hoisted.runTurnMock,
        getCapabilities: hoisted.getCapabilitiesMock,
        getStatus: hoisted.getStatusMock,
        setMode: hoisted.setModeMock,
        setConfigOption: hoisted.setConfigOptionMock,
        doctor: hoisted.doctorMock,
        cancel: hoisted.cancelMock,
        close: hoisted.closeMock,
      },
    };
    hoisted.requireAcpRuntimeBackendMock.mockReset().mockReturnValue(runtimeBackend);
    hoisted.getAcpRuntimeBackendMock.mockReset().mockReturnValue(runtimeBackend);
    acpManagerTesting.setAcpSessionManagerForTests({
      initializeSession: async (input: {
        sessionKey: string;
        agent: string;
        mode: "persistent" | "oneshot";
        cwd?: string;
      }) => {
        const backend = hoisted.requireAcpRuntimeBackendMock("acpx") as {
          id?: string;
          runtime: typeof runtimeBackend.runtime;
        };
        const ensured = await hoisted.ensureSessionMock({
          sessionKey: input.sessionKey,
          agent: input.agent,
          mode: input.mode,
          cwd: input.cwd,
        });
        const now = Date.now();
        const meta = {
          backend: ensured.backend ?? "acpx",
          agent: input.agent,
          runtimeSessionName: ensured.runtimeSessionName ?? `${input.sessionKey}:runtime`,
          mode: input.mode,
          state: "idle" as const,
          lastActivityAt: now,
          ...(input.cwd ? { cwd: input.cwd, runtimeOptions: { cwd: input.cwd } } : {}),
          ...(typeof ensured.agentSessionId === "string" || typeof ensured.backendSessionId === "string"
            ? {
                identity: {
                  state: "resolved" as const,
                  source: "status" as const,
                  acpxSessionId: typeof ensured.backendSessionId === "string" ? ensured.backendSessionId : "acpx-1",
                  agentSessionId:
                    typeof ensured.agentSessionId === "string" ? ensured.agentSessionId : input.sessionKey,
                  lastUpdatedAt: now,
                },
              }
            : {}),
        };
        await hoisted.upsertAcpSessionMetaMock({
          sessionKey: input.sessionKey,
          mutate: () => meta,
        });
        return {
          runtime: backend.runtime,
          handle: {
            backend: meta.backend,
            runtimeSessionName: meta.runtimeSessionName,
          },
          meta,
        };
      },
      resolveSession: (input: { sessionKey: string }) => {
        const entry = hoisted.readAcpSessionEntryMock({
          sessionKey: input.sessionKey,
        }) as { acp?: Record<string, unknown> } | null;
        const meta =
          entry?.acp ??
          ({
            backend: "acpx",
            agent: "codex",
            runtimeSessionName: `${input.sessionKey}:runtime`,
            mode: "persistent",
            state: "idle",
            lastActivityAt: Date.now(),
          } as const);
        return {
          kind: "ready" as const,
          sessionKey: input.sessionKey,
          meta,
        };
      },
      cancelSession: async (input: unknown) => {
        await hoisted.cancelMock(input);
      },
      getSessionStatus: async (input: { sessionKey: string }) => {
        const status = await hoisted.getStatusMock(input);
        const entry = hoisted.readAcpSessionEntryMock({
          sessionKey: input.sessionKey,
        }) as { acp?: Record<string, unknown> } | null;
        const meta = entry?.acp ?? {};
        return {
          sessionKey: input.sessionKey,
          backend: typeof meta.backend === "string" ? meta.backend : "acpx",
          agent: typeof meta.agent === "string" ? meta.agent : "codex",
          identity: meta.identity,
          state: meta.state ?? "idle",
          mode: meta.mode ?? "persistent",
          runtimeOptions: meta.runtimeOptions ?? {},
          capabilities: {
            controls: ["session/set_mode", "session/set_config_option", "session/status"],
          },
          runtimeStatus: status,
          lastActivityAt: typeof meta.lastActivityAt === "number" ? meta.lastActivityAt : Date.now(),
          ...(typeof meta.lastError === "string" ? { lastError: meta.lastError } : {}),
        };
      },
      getObservabilitySnapshot: () => ({
        runtimeCache: { activeSessions: 0, idleTtlMs: 0, evictedTotal: 0 },
        turns: {
          active: 0,
          queueDepth: 0,
          completed: 0,
          failed: 0,
          averageLatencyMs: 0,
          maxLatencyMs: 0,
        },
        errorsByCode: {},
      }),
      runTurn: async (input: { onEvent?: (event: unknown) => Promise<void> | void }) => {
        for await (const event of hoisted.runTurnMock(input) as AsyncIterable<unknown>) {
          await input.onEvent?.(event);
        }
      },
      setSessionRuntimeMode: async (input: { sessionKey: string; runtimeMode: string }) => {
        await hoisted.setModeMock(input);
        return { mode: input.runtimeMode };
      },
      // As the manager's own does (`ensureRuntimeHandle`): a config option brings the harness's runtime up first.
      setSessionConfigOption: async (input: { sessionKey: string; key: string; value: string }) => {
        await hoisted.ensureSessionMock({ sessionKey: input.sessionKey, agent: "claude", mode: "persistent" });
        await hoisted.setConfigOptionMock(input);
        return { [input.key]: input.value };
      },
      updateSessionRuntimeOptions: async (input: { patch: Record<string, unknown> }) => {
        hoisted.updateOptionsMock(input);
        return input.patch;
      },
      resetSessionRuntimeOptions: async (input: unknown) => {
        hoisted.resetOptionsMock(input);
        return {};
      },
      closeSession: async (input: { clearMeta?: boolean; sessionKey: string }) => {
        await hoisted.closeMock(input);
        if (input.clearMeta === true) {
          await hoisted.upsertAcpSessionMetaMock({
            sessionKey: input.sessionKey,
            mutate: () => null,
          });
        }
        return {
          runtimeClosed: true,
          metaCleared: input.clearMeta === true,
        };
      },
    });
  });

  it("returns null when the message is not /acp", async () => {
    const result = await runDiscordAcpCommand("/status");
    expect(result).toBeNull();
  });

  it("shows help by default", async () => {
    const result = await runDiscordAcpCommand("/acp");
    expect(result?.reply?.text).toContain("ACP commands:");
    expect(result?.reply?.text).toContain("/acp cancel");
  });

  // /acp spawn went with the harness agents: a person writes to a harness agent, an agent starts one with teammate.
  it("starts no harness for /acp spawn, and shows the commands instead", async () => {
    const result = await runDiscordAcpCommand("/acp spawn codex --cwd /home/bob/clawd");
    expect(result?.reply?.text).toContain("ACP commands:");
    expect(result?.reply?.text).not.toContain("/acp spawn");
    expect(hoisted.callGatewayMock).not.toHaveBeenCalledWith(expect.objectContaining({ method: "sessions.patch" }));
  });

  // A thread bound to a harness is a messaging channel's: its /acp actions are refused like any other's.
  it("refuses to cancel the ACP session bound to the current thread", async () => {
    mockBoundThreadSession({ state: "running" });
    const result = await runThreadAcpCommand("/acp cancel", baseCfg);
    expect(result?.reply?.text).toContain("operator.admin");
    expect(hoisted.cancelMock).not.toHaveBeenCalled();
  });

  it("cancels the ACP session the operator names", async () => {
    mockBoundThreadSession({ state: "running" });
    const result = await handleAcpCommand(createOperatorParams(`/acp cancel ${defaultAcpSessionKey}`), true);
    expect(result?.reply?.text).toContain(`Cancel requested for ACP session ${defaultAcpSessionKey}`);
    expect(hoisted.cancelMock).toHaveBeenCalledWith({
      cfg: baseCfg,
      reason: "manual-cancel",
      sessionKey: defaultAcpSessionKey,
    });
  });

  it("sends steer instructions via ACP runtime", async () => {
    hoisted.callGatewayMock.mockImplementation(async (request: { method?: string }) => {
      if (request.method === "sessions.resolve") {
        return { key: defaultAcpSessionKey };
      }
      return { ok: true };
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue(createAcpSessionEntry());
    hoisted.runTurnMock.mockImplementation(async function* () {
      yield { type: "text_delta", text: "Applied steering." };
      yield { type: "done" };
    });

    const result = await handleAcpCommand(createInternalSteerParams(), true);

    expect(hoisted.runTurnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "steer",
        text: "tighten logging",
      }),
    );
    expect(result?.reply?.text).toContain("Applied steering.");
  });

  // Review of PR #176, F2: a steer is a turn nothing stamped. A report the harness sends in it, or after it, must not
  // borrow the operator's turn that settled before it.
  it("holds a steer's turn as outside, so a report in it or after it is outside", async () => {
    const { holdHarnessTurnOrigin, readHarnessReportTurn, resetHarnessTurnOriginsForTests } =
      await import("../../acp/control-plane/harness-turn-origin.js");
    resetHarnessTurnOriginsForTests();
    holdHarnessTurnOrigin({
      sessionKey: defaultAcpSessionKey,
      runId: "operator-run",
      origin: { origin: "operator", passedOn: false },
    })();
    expect(readHarnessReportTurn(defaultAcpSessionKey).origin.origin).toBe("operator");
    hoisted.callGatewayMock.mockImplementation(async (request: { method?: string }) => {
      if (request.method === "sessions.resolve") {
        return { key: defaultAcpSessionKey };
      }
      return { ok: true };
    });
    hoisted.readAcpSessionEntryMock.mockReturnValue(createAcpSessionEntry());
    const during: Array<string | undefined> = [];
    // The stand-in manager calls no turn hooks, so the turn runs the ones the steer gave it, as the manager does.
    hoisted.runTurnMock.mockImplementation(async function* (input: {
      onTurnStart?: () => Promise<void>;
      onTurnSettled?: (outcome: { failed: boolean; cancelled: boolean }) => Promise<void>;
    }) {
      await input.onTurnStart?.();
      during.push(readHarnessReportTurn(defaultAcpSessionKey).origin.origin ?? "outside");
      await input.onTurnSettled?.({ failed: false, cancelled: false });
      yield { type: "done" };
    });

    await handleAcpCommand(createInternalSteerParams(), true);

    expect(during).toEqual(["outside"]);
    expect(readHarnessReportTurn(defaultAcpSessionKey).origin.origin).toBeUndefined();
    resetHarnessTurnOriginsForTests();
  });

  // A Telegram topic's steer is a messaging channel's: refused before its bound session is driven (Frank, 23 Nov 2026).
  it("refuses /acp steer from a bound Telegram topic, though it names its session", async () => {
    hoisted.sessionBindingResolveByConversationMock.mockImplementation(
      (ref: { channel?: string; accountId?: string; conversationId?: string }) =>
        ref.channel === "telegram" && ref.accountId === "default" && ref.conversationId === "-1003841603622:topic:498"
          ? createSessionBinding({
              targetSessionKey: defaultAcpSessionKey,
              conversation: {
                channel: "telegram",
                accountId: "default",
                conversationId: "-1003841603622:topic:498",
              },
            })
          : null,
    );
    hoisted.readAcpSessionEntryMock.mockReturnValue(createAcpSessionEntry());
    hoisted.runTurnMock.mockImplementation(async function* () {
      yield { type: "text_delta", text: "Viewed diver package." };
      yield { type: "done" };
    });

    const result = await runTelegramAcpCommand("/acp steer use npm to view package diver");

    expect(hoisted.runTurnMock).not.toHaveBeenCalled();
    expect(result?.reply?.text).toContain("operator.admin");
  });

  it("blocks /acp steer when ACP dispatch is disabled by policy", async () => {
    const cfg = {
      ...baseCfg,
      acp: {
        ...baseCfg.acp,
        dispatch: { enabled: false },
      },
    } satisfies PlayerOneConfig;
    const result = await handleAcpCommand(createInternalSteerParams({ cfg }), true);
    expect(result?.reply?.text).toContain("ACP dispatch is disabled by policy");
    expect(hoisted.runTurnMock).not.toHaveBeenCalled();
  });

  describe("who may steer a harness", () => {
    it("refuses a steer from an authorised sender on an external channel, and the harness gets nothing", async () => {
      mockSteerTarget();
      const result = await runDiscordAcpCommand(`/acp steer --session ${defaultAcpSessionKey} tighten logging`);
      expect(result?.shouldContinue).toBe(false);
      expect(result?.reply?.text).toContain("operator.admin");
      expect(hoisted.runTurnMock).not.toHaveBeenCalled();
    });

    it("does not count admin scopes an external channel's context carries", async () => {
      mockSteerTarget();
      const params = createDiscordParams(`/acp steer --session ${defaultAcpSessionKey} tighten logging`);
      params.ctx.GatewayClientScopes = ["operator.admin"];
      params.command.senderIsOwner = true;
      const result = await handleAcpCommand(params, true);
      expect(result?.reply?.text).toContain("operator.admin");
      expect(hoisted.runTurnMock).not.toHaveBeenCalled();
    });

    it("refuses a steer on the internal channel without operator.admin", async () => {
      mockSteerTarget();
      const result = await handleAcpCommand(createInternalSteerParams({ scopes: ["operator.write"] }), true);
      expect(result?.reply?.text).toContain("operator.admin");
      expect(hoisted.runTurnMock).not.toHaveBeenCalled();
    });

    it("refuses an external contact's steer at the harness door, with the check a message meets", async () => {
      mockSteerTarget();
      // Past the command's gate, as any other caller of the steer would be: the floor in the steer itself refuses it.
      const params = createDiscordParams(`/acp steer --session ${defaultAcpSessionKey} tighten logging`);
      params.command.senderIsOwner = false;
      params.command.ownerAuthoritySource = "none";
      const result = await handleAcpSteerAction(params, ["--session", defaultAcpSessionKey, "tighten", "logging"]);
      expect(result.reply?.text).toMatch(OUTSIDE_REFUSAL);
      expect(hoisted.runTurnMock).not.toHaveBeenCalled();
    });

    // A harness's teammate send and its MCP report, as their doors deliver them: no client scopes, and stamped with
    // the turn they speak from, which may be the operator's. Two layers refuse them, and each is pinned on its own:
    // - first, no turn but an `external_user` one is a command's sender (T-1205, `command-auth.ts`,
    //   `isNonUserReplyTurn`), so /acp stops before it reads the session: no reply, no gateway call, no steer;
    // - under it, with that first layer taken away (`isAuthorizedSender` forced true), the admin gate refuses a
    //   stamped send and the inside rule refuses an unstamped one (`commands-acp/gate.ts`).
    it.each(HARNESS_SENDS)(
      "refuses a steer that arrives as %s, stamped as the operator's, before it reads the session",
      async (_label, provenance) => {
        mockSteerTarget();
        const params = createInternalSteerParams({
          scopes: [],
          inputProvenance: { ...provenance, origin: "operator" },
        });
        const result = await handleAcpCommand(params, true);
        expectDroppedAsNonUserTurn(params, result);
      },
    );

    it.each(HARNESS_SENDS)(
      "refuses a steer that arrives as %s with no stamp, even with admin scopes, before it reads the session",
      async (_label, provenance) => {
        mockSteerTarget();
        const params = createInternalSteerParams({ inputProvenance: { ...provenance } });
        const result = await handleAcpCommand(params, true);
        expectDroppedAsNonUserTurn(params, result);
      },
    );

    it.each(HARNESS_SENDS)(
      "with the sender check taken away, the admin gate still refuses %s stamped as the operator's",
      async (_label, provenance) => {
        mockSteerTarget();
        const params = createInternalSteerParams({
          scopes: [],
          inputProvenance: { ...provenance, origin: "operator" },
        });
        params.command.isAuthorizedSender = true;
        const result = await handleAcpCommand(params, true);
        expect(result?.reply?.text).toContain("operator.admin");
        expect(hoisted.runTurnMock).not.toHaveBeenCalled();
      },
    );

    it.each(HARNESS_SENDS)(
      "with the sender check taken away, the inside rule still refuses %s with no stamp, even with admin scopes",
      async (_label, provenance) => {
        mockSteerTarget();
        const params = createInternalSteerParams({ inputProvenance: { ...provenance } });
        params.command.isAuthorizedSender = true;
        const result = await handleAcpCommand(params, true);
        expect(result?.reply?.text).toMatch(OUTSIDE_REFUSAL);
        expect(hoisted.runTurnMock).not.toHaveBeenCalled();
      },
    );

    // The turn as the harness will read it: its session's own recorded origin, as a message to it is judged.
    it("refuses the operator's steer to a harness whose session a contact started", async () => {
      mockSteerTarget();
      hoisted.sessionOrigins.set(defaultAcpSessionKey, "contact");
      const result = await handleAcpCommand(createInternalSteerParams(), true);
      expect(result?.reply?.text).toMatch(OUTSIDE_REFUSAL);
      expect(hoisted.runTurnMock).not.toHaveBeenCalled();
    });

    it.each([
      ["the harness session's row", defaultAcpSessionKey],
      ["the steering chat's row", "agent:main:main"],
    ])("refuses the steer when %s cannot be read", async (_label, unreadableKey) => {
      mockSteerTarget();
      hoisted.sessionOrigins.set(unreadableKey, "unreadable");
      const result = await handleAcpCommand(createInternalSteerParams(), true);
      expect(result?.reply?.text).toMatch(OUTSIDE_REFUSAL);
      expect(hoisted.runTurnMock).not.toHaveBeenCalled();
    });

    it("lets the operator steer from the internal channel with operator.admin", async () => {
      mockSteerTarget();
      const result = await handleAcpCommand(createInternalSteerParams(), true);
      expect(hoisted.runTurnMock).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "steer", sessionKey: defaultAcpSessionKey, text: "tighten logging" }),
      );
      expect(result?.reply?.text).toContain("Applied steering.");
    });

    // A timer's turn is `internal_system`, so since T-1205 its text is never a command, even a timer the operator
    // wrote. Frank chose to keep it so on 6 Dec 2026 (arc decision D-1206-operator-timers-run-commands). A timer
    // still reaches a harness through its agent's tools (`teammate`, the subagents steer), judged by the inside rule.
    it("refuses a steer stamped by an operator-written timer, before it reads the session", async () => {
      mockSteerTarget();
      const params = createInternalSteerParams({ inputProvenance: OPERATOR_TIMER_PROVENANCE });
      const result = await handleAcpCommand(params, true);
      expectDroppedAsNonUserTurn(params, result);
    });

    // Under that, the gate's own two halves still let the operator's timer through (the inside rule, 24 Nov 2026):
    // called directly, as `commands-acp.ts` and `targets.ts` call them.
    it("passes both of the gate's checks for a steer stamped by an operator-written timer", async () => {
      mockSteerTarget();
      const params = createInternalSteerParams({ inputProvenance: OPERATOR_TIMER_PROVENANCE });
      expect(acpSessionActionScopeBlock(params, "steer")).toBeNull();
      await expect(acpSessionTargetRefusal(params, defaultAcpSessionKey)).resolves.toBeUndefined();
    });
  });

  // One rule for every /acp action that acts on a session (T-591419145405): operator.admin on every channel, client
  // scopes counted only on the internal channel, then the check a message to a harness meets (`harnessTargetRefusal`).
  describe("who may act on a harness's session", () => {
    it.each(SESSION_ACTIONS)(
      "refuses /acp %s from an allowlisted contact on Telegram, and the harness is not touched",
      async (_action, body) => {
        mockHarnessTarget();
        const result = await handleAcpCommand(createAllowlistedContactParams(body), true);
        expect(result?.shouldContinue).toBe(false);
        expect(result?.reply?.text).toContain("operator.admin");
        expect(harnessWasActedOn()).toBe(false);
      },
    );

    it.each(SESSION_ACTIONS)(
      "refuses /acp %s from the operator on Telegram, admin scopes in its context or not",
      async (_action, body) => {
        mockHarnessTarget();
        const params = createAllowlistedContactParams(body);
        params.command.senderIsOwner = true;
        params.ctx.GatewayClientScopes = ["operator.admin"];
        const result = await handleAcpCommand(params, true);
        expect(result?.reply?.text).toContain("operator.admin");
        expect(harnessWasActedOn()).toBe(false);
      },
    );

    // The words are pinned here, not imported: a refusal must say in plain words how to fix it (trust manager, #207).
    it.each(SESSION_ACTIONS)(
      "says first how to fix a refused /acp %s: send it from the dashboard",
      async (action, body) => {
        mockHarnessTarget();
        const contact = await handleAcpCommand(createAllowlistedContactParams(body), true);
        const operatorParams = createAllowlistedContactParams(body);
        operatorParams.command.senderIsOwner = true;
        const operator = await handleAcpCommand(operatorParams, true);
        for (const result of [contact, operator]) {
          expect(result?.reply?.text).toBe(
            "/acp session commands work from the dashboard: open it, sign in as the operator and send the command there." +
              ` /acp ${action} acts on a coding harness, so it requires operator.admin, which no messaging channel carries.`,
          );
        }
      },
    );

    it.each(SESSION_ACTIONS)(
      "refuses the operator's /acp %s to a harness whose session a contact started",
      async (_action, body) => {
        mockHarnessTarget();
        hoisted.sessionOrigins.set(HARNESS_KEY, "contact");
        const result = await handleAcpCommand(createOperatorParams(body), true);
        expect(result?.reply?.text).toMatch(OUTSIDE_REFUSAL);
        expect(harnessWasActedOn()).toBe(false);
      },
    );

    it.each(SESSION_ACTIONS)("lets the operator run /acp %s from the dashboard", async (_action, body) => {
      mockHarnessTarget();
      const result = await handleAcpCommand(createOperatorParams(body), true);
      expect(result?.reply?.text).not.toContain("operator.admin");
      expect(result?.reply?.text).not.toMatch(OUTSIDE_REFUSAL);
      expect(harnessWasActedOn()).toBe(true);
    });

    // setSessionConfigOption brings the runtime up (`ensureRuntimeHandle`) with none of start.ts's guards, so a
    // non-admin must never reach it: for each action that calls it, nothing starts.
    it.each([
      ["set", `/acp set approval_policy never ${HARNESS_KEY}`],
      ["permissions", `/acp permissions bypassPermissions ${HARNESS_KEY}`],
      ["model", `/acp model gpt-5.4 ${HARNESS_KEY}`],
      ["timeout", `/acp timeout 60 ${HARNESS_KEY}`],
    ])("brings no harness up for a non-admin's /acp %s", async (_action, body) => {
      mockHarnessTarget();
      await handleAcpCommand(createAllowlistedContactParams(body), true);
      expect(hoisted.ensureSessionMock).not.toHaveBeenCalled();
      expect(hoisted.setConfigOptionMock).not.toHaveBeenCalled();
      // The same command from the operator does bring it up, so the check above can see a start.
      await handleAcpCommand(createOperatorParams(body), true);
      expect(hoisted.ensureSessionMock).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: HARNESS_KEY }));
    });
  });

  it("closes an ACP session the operator names, unbinds thread targets, and clears metadata", async () => {
    mockBoundThreadSession();
    hoisted.sessionBindingUnbindMock.mockResolvedValue([createBoundThreadSession() as SessionBindingRecord]);

    const result = await handleAcpCommand(createOperatorParams(`/acp close ${defaultAcpSessionKey}`), true);

    expect(hoisted.closeMock).toHaveBeenCalledTimes(1);
    expect(hoisted.sessionBindingUnbindMock).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionKey: defaultAcpSessionKey,
        reason: "manual",
      }),
    );
    expect(hoisted.upsertAcpSessionMetaMock).toHaveBeenCalled();
    expect(result?.reply?.text).toContain("Removed 1 binding");
  });

  it("lists ACP sessions from the session store", async () => {
    hoisted.sessionBindingListBySessionMock.mockImplementation((key: string) =>
      key === defaultAcpSessionKey ? [createBoundThreadSession(key) as SessionBindingRecord] : [],
    );
    hoisted.loadSessionStoreMock.mockReturnValue({
      [defaultAcpSessionKey]: {
        sessionId: "sess-1",
        updatedAt: Date.now(),
        label: "codex-main",
        acp: {
          backend: "acpx",
          agent: "codex",
          runtimeSessionName: "runtime-1",
          mode: "persistent",
          state: "idle",
          lastActivityAt: Date.now(),
        },
      },
      "agent:main:main": {
        sessionId: "sess-main",
        updatedAt: Date.now(),
      },
    });

    const result = await handleAcpCommand(createOwnerDirectMessageParams("/acp sessions"), true);

    expect(result?.reply?.text).toContain("ACP sessions:");
    expect(result?.reply?.text).toContain("codex-main");
    expect(result?.reply?.text).toContain(`thread:${defaultThreadId}`);
  });

  it("shows ACP status for the ACP session the operator names", async () => {
    mockBoundThreadSession({
      identity: {
        state: "resolved",
        source: "status",
        acpxSessionId: "acpx-sid-1",
        agentSessionId: "codex-sid-1",
        lastUpdatedAt: Date.now(),
      },
    });
    const result = await handleAcpCommand(createOperatorParams(`/acp status ${defaultAcpSessionKey}`), true);

    expect(result?.reply?.text).toContain("ACP status:");
    expect(result?.reply?.text).toContain(`session: ${defaultAcpSessionKey}`);
    expect(result?.reply?.text).toContain("agent session id: codex-sid-1");
    expect(result?.reply?.text).toContain("acpx session id: acpx-sid-1");
    expect(result?.reply?.text).toContain("capabilities:");
    expect(hoisted.getStatusMock).toHaveBeenCalledTimes(1);
  });

  it("updates ACP runtime mode via /acp set-mode", async () => {
    mockBoundThreadSession();
    const result = await handleAcpCommand(createOperatorParams(`/acp set-mode plan ${defaultAcpSessionKey}`), true);

    expect(hoisted.setModeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cfg: baseCfg,
        runtimeMode: "plan",
        sessionKey: defaultAcpSessionKey,
      }),
    );
    expect(result?.reply?.text).toContain("Updated ACP runtime mode");
  });

  it("blocks mutating /acp actions for internal operator.write clients", async () => {
    const result = await runInternalAcpCommand({
      commandBody: "/acp set-mode plan",
      scopes: ["operator.write"],
    });

    expect(result?.shouldContinue).toBe(false);
    expect(result?.reply?.text).toContain("requires operator.admin");
  });

  it("blocks /acp status for internal operator.write clients", async () => {
    const result = await runInternalAcpCommand({
      commandBody: "/acp status",
      scopes: ["operator.write"],
    });

    expect(result?.shouldContinue).toBe(false);
    expect(result?.reply?.text).toContain("requires operator.admin");
  });

  it("blocks /acp sessions for internal operator.write clients and allows operator.admin", async () => {
    hoisted.listAcpSessionEntriesMock.mockResolvedValue([
      createAcpSessionEntry({
        identity: {
          state: "resolved",
          source: "status",
          acpxSessionId: "runtime-1",
          agentSessionId: "session-1",
          lastUpdatedAt: Date.now(),
        },
      }),
    ]);

    const denied = await runInternalAcpCommand({
      commandBody: "/acp sessions",
      scopes: ["operator.write"],
    });
    expect(denied?.shouldContinue).toBe(false);
    expect(denied?.reply?.text).toContain("requires operator.admin");

    const allowed = await runInternalAcpCommand({
      commandBody: "/acp sessions",
      scopes: ["operator.admin"],
    });
    expect(allowed?.shouldContinue).toBe(false);
    expect(allowed?.reply?.text).toContain("ACP sessions");
  });

  it("allows mutating /acp actions for internal operator.admin clients", async () => {
    mockBoundThreadSession();

    const result = await runInternalAcpCommand({
      commandBody: "/acp set-mode plan",
      scopes: ["operator.admin"],
    });

    expect(hoisted.setModeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cfg: baseCfg,
        runtimeMode: "plan",
      }),
    );
    expect(result?.reply?.text).toContain("Updated ACP runtime mode");
  });

  it("updates ACP config options and keeps cwd local when using /acp set", async () => {
    mockBoundThreadSession();

    const setModel = await handleAcpCommand(
      createOperatorParams(`/acp set model gpt-5.4 ${defaultAcpSessionKey}`),
      true,
    );
    expect(hoisted.setConfigOptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "model",
        value: "gpt-5.4",
      }),
    );
    expect(setModel?.reply?.text).toContain("Updated ACP config option");

    hoisted.setConfigOptionMock.mockClear();
    const setCwd = await handleAcpCommand(
      createOperatorParams(`/acp set cwd /tmp/worktree ${defaultAcpSessionKey}`),
      true,
    );
    expect(hoisted.setConfigOptionMock).not.toHaveBeenCalled();
    expect(setCwd?.reply?.text).toContain("Updated ACP cwd");
  });

  it.each(["/acp model", "/acp set model", "/acp set MODEL"])(
    "refuses an account named with %s, writes nothing, and ends with the command that sets the model",
    async (command) => {
      mockBoundThreadSession();

      const result = await handleAcpCommand(
        createOperatorParams(`${command} openai-codex/gpt-5.4@openai-codex:work ${defaultAcpSessionKey}`),
        true,
      );

      expect(result?.shouldContinue).toBe(false);
      expect(result?.reply?.text).toBe(
        `Nothing was changed: a chat on Codex can't be set to one account. Its accounts come from its account pool (Admin, Harnesses). To change only the model, send ${command} openai-codex/gpt-5.4 ${defaultAcpSessionKey}`,
      );
      expect(hoisted.setConfigOptionMock).not.toHaveBeenCalled();
      expect(hoisted.upsertAcpSessionMetaMock).not.toHaveBeenCalled();
    },
  );

  it.each(["/acp model", "/acp set model"])(
    "points to /model for an account named with %s in a Claude Code chat, and writes nothing",
    async (command) => {
      mockBoundThreadSession();
      const base = createAcpSessionEntry();
      hoisted.readAcpSessionEntryMock.mockReturnValue({ ...base, acp: { ...base.acp, agent: "claude" } });

      const result = await handleAcpCommand(
        createOperatorParams(`${command} anthropic/claude-opus-5-5@anthropic:work ${defaultAcpSessionKey}`),
        true,
      );

      expect(result?.reply?.text).toBe(
        `Nothing was changed: /acp sets the model alone. To name the account as well, send /model <provider/model>@<account> in the chat on Claude Code. To change only the model, send ${command} anthropic/claude-opus-5-5 ${defaultAcpSessionKey}`,
      );
      expect(hoisted.setConfigOptionMock).not.toHaveBeenCalled();
    },
  );

  describe("on a chat the operator named an account for", () => {
    const row: Partial<SessionEntry> = {};
    const endsPick = () => {
      delete row.authProfileOverride;
      delete row.authProfileOverrideSource;
    };
    beforeEach(() => {
      Object.assign(row, {
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "anthropic:sam@example.com", // pii-ok
        authProfileOverrideSource: "user",
      });
      mockBoundThreadSession();
      const base = createAcpSessionEntry();
      hoisted.readAcpSessionEntryMock.mockImplementation(() => ({
        ...base,
        acp: { ...base.acp, agent: "claude" },
        entry: { ...row, acp: { ...base.acp, agent: "claude" } },
      }));
    });

    it.each(["/acp model claude-sonnet-5", "/acp set model claude-sonnet-5", "/acp reset-options"])(
      "says that %s ended it, without the account's id or email",
      async (command) => {
        hoisted.setConfigOptionMock.mockImplementationOnce(async () => endsPick());
        hoisted.resetOptionsMock.mockImplementationOnce(endsPick);

        const result = await handleAcpCommand(createOperatorParams(`${command} ${defaultAcpSessionKey}`), true);

        expect(result?.reply?.text).toContain("✅");
        expect(result?.reply?.text).toContain("no longer applies: its pool's accounts pay now");
        expect(result?.reply?.text).not.toContain("sam@example.com"); // pii-ok
      },
    );

    it("says nothing of it when another option is set", async () => {
      const result = await handleAcpCommand(
        createOperatorParams(`/acp set thought_level high ${defaultAcpSessionKey}`),
        true,
      );

      expect(result?.reply?.text).toContain("Updated ACP config option");
      expect(result?.reply?.text).not.toContain("no longer applies");
    });
  });

  it("reads the chat under the key the session manager writes to when an account is named", async () => {
    mockSessionsResolveByKey();
    hoisted.readAcpSessionEntryMock.mockImplementation((args: { sessionKey: string }) =>
      args.sessionKey === "agent:codex:home" ? createAcpSessionEntry({ sessionKey: args.sessionKey }) : null,
    );
    const params = createOperatorParams("/acp model openai-codex/gpt-5.4@openai-codex:work agent:codex:main");
    params.cfg = { ...baseCfg, session: { ...baseCfg.session, mainKey: "home" } };

    const result = await handleAcpCommand(params, true);

    expect(result?.reply?.text).toContain("a chat on Codex can't be set to one account");
    expect(hoisted.setConfigOptionMock).not.toHaveBeenCalled();
  });

  it("leaves a chat that runs on no harness to the session manager's own refusal", async () => {
    mockSessionsResolveByKey();
    hoisted.setConfigOptionMock.mockRejectedValueOnce(
      new AcpRuntimeError("ACP_SESSION_INIT_FAILED", `Session is not ACP-enabled: ${defaultAcpSessionKey}`),
    );

    const result = await handleAcpCommand(
      createOperatorParams(`/acp model openai-codex/gpt-5.4@openai-codex:work ${defaultAcpSessionKey}`),
      true,
    );

    expect(hoisted.setConfigOptionMock).toHaveBeenCalledTimes(1);
    expect(result?.reply?.text).toContain("Session is not ACP-enabled");
  });

  it("sets a model whose own name ends in a date after an @", async () => {
    mockBoundThreadSession();

    const result = await handleAcpCommand(
      createOperatorParams(`/acp model openai-codex/gpt-5.4@20260305 ${defaultAcpSessionKey}`),
      true,
    );

    expect(hoisted.setConfigOptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ key: "model", value: "openai-codex/gpt-5.4@20260305" }),
    );
    expect(result?.reply?.text).toContain("Updated ACP model");
  });

  it("takes an @ in any other /acp set value as it is", async () => {
    mockBoundThreadSession();

    await handleAcpCommand(createOperatorParams(`/acp set owner team@example ${defaultAcpSessionKey}`), true);

    expect(hoisted.setConfigOptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ key: "owner", value: "team@example" }),
    );
  });

  it("rejects non-absolute cwd values via ACP runtime option validation", async () => {
    mockBoundThreadSession();

    const result = await handleAcpCommand(createOperatorParams(`/acp cwd relative/path ${defaultAcpSessionKey}`), true);

    expect(result?.reply?.text).toContain("ACP error (ACP_INVALID_RUNTIME_OPTION)");
    expect(result?.reply?.text).toContain("absolute path");
  });

  it("rejects invalid timeout values before backend config writes", async () => {
    mockBoundThreadSession();

    const result = await handleAcpCommand(createOperatorParams(`/acp timeout 10s ${defaultAcpSessionKey}`), true);

    expect(result?.reply?.text).toContain("ACP error (ACP_INVALID_RUNTIME_OPTION)");
    expect(hoisted.setConfigOptionMock).not.toHaveBeenCalled();
  });

  it("returns actionable doctor output when backend is missing", async () => {
    hoisted.getAcpRuntimeBackendMock.mockReturnValue(null);
    hoisted.requireAcpRuntimeBackendMock.mockImplementation(() => {
      throw new AcpRuntimeError(
        "ACP_BACKEND_MISSING",
        "ACP runtime backend is not configured. Install and enable the acpx runtime plugin.",
      );
    });

    const result = await handleAcpCommand(createOwnerDirectMessageParams("/acp doctor"), true);

    expect(result?.reply?.text).toContain("ACP doctor:");
    expect(result?.reply?.text).toContain("healthy: no");
    expect(result?.reply?.text).toContain("next:");
  });

  it("shows deterministic install instructions via /acp install", async () => {
    const result = await handleAcpCommand(createOwnerDirectMessageParams("/acp install"), true);

    expect(result?.reply?.text).toContain("ACP install:");
    expect(result?.reply?.text).toContain("run:");
    expect(result?.reply?.text).toContain("then: /acp doctor");
  });

  it.each(["sessions", "doctor", "install"])("keeps /acp %s for the owner in a direct chat", async (action) => {
    expect(await handleAcpCommand(createAllowlistedContactParams(`/acp ${action}`), true)).toEqual({
      shouldContinue: false,
    });
    const direct = await runDiscordAcpCommand(`/acp ${action}`);
    expect(direct?.shouldContinue).toBe(false);
    expect(direct?.reply?.text).toContain(`Only the owner can run /acp ${action} here.`);

    const ownerInGroup = createDiscordParams(`/acp ${action}`);
    ownerInGroup.command.senderIsOwner = true;
    ownerInGroup.isGroup = true;
    ownerInGroup.ctx.ChatType = "group";
    expect(await handleAcpCommand(ownerInGroup, true)).toEqual({ shouldContinue: false });

    const ownerInChannel = createDiscordParams(`/acp ${action}`);
    ownerInChannel.command.senderIsOwner = true;
    ownerInChannel.sessionKey = "agent:main:discord:channel:parent-1";
    expect(await handleAcpCommand(ownerInChannel, true)).toEqual({ shouldContinue: false });

    const ownerInSandbox = createDiscordParams(`/acp ${action}`, {
      ...baseCfg,
      agents: { defaults: { sandbox: { mode: "all" } } },
    });
    ownerInSandbox.command.senderIsOwner = true;
    const sandboxed = await handleAcpCommand(ownerInSandbox, true);
    expect(sandboxed?.shouldContinue).toBe(false);
    expect(sandboxed?.reply?.text).toContain(`Only the owner can run /acp ${action} in the web app.`);
  });

  describe("who may run /acp sessions, doctor, and install", () => {
    const DIAGNOSTIC_ACTIONS = [
      ["sessions", "/acp sessions", "ACP sessions:"],
      ["doctor", "/acp doctor", "ACP doctor:"],
      ["install", "/acp install", "ACP install:"],
    ] as const;

    it.each(DIAGNOSTIC_ACTIONS)(
      "allows the operator to run /acp %s from the dashboard",
      async (_action, body, heading) => {
        const result = await handleAcpCommand(createOperatorParams(body), true);
        expect(result?.reply?.text).toContain(heading);
      },
    );

    it.each(DIAGNOSTIC_ACTIONS)(
      "allows an owner app to run /acp %s on the internal channel",
      async (_action, body, heading) => {
        const params = buildCommandTestParams(body, baseCfg, {
          Provider: INTERNAL_MESSAGE_CHANNEL,
          Surface: INTERNAL_MESSAGE_CHANNEL,
          OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
          OriginatingTo: "webchat:conversation-1",
          GatewayClientScopes: ["operator.write"],
          InputProvenance: { kind: "external_user", sourceChannel: "arc-app", origin: "operator" },
        });
        params.command.channel = INTERNAL_MESSAGE_CHANNEL;
        params.command.isAuthorizedSender = true;
        params.command.senderIsOwner = false;
        const result = await handleAcpCommand(params, true);
        expect(result?.reply?.text).toContain(heading);
      },
    );

    it.each(DIAGNOSTIC_ACTIONS)(
      "allows the operator to run /acp %s from their own channel DM",
      async (_action, body, heading) => {
        const result = await handleAcpCommand(
          createOwnerDirectMessageParams(body, { channel: "telegram", senderId: "123456" }),
          true,
        );
        expect(result?.reply?.text).toContain(heading);
      },
    );

    it.each(DIAGNOSTIC_ACTIONS)(
      "refuses /acp %s from non-owner DM contacts, group chats, IRC, and non-owner internal connections",
      async (_action, body, heading) => {
        const contactDm = createOwnerDirectMessageParams(body, { channel: "telegram", senderId: "contact-7" });
        contactDm.command.senderIsOwner = false;
        contactDm.command.ownerAuthoritySource = "none";

        const ownerInGroup = createOwnerDirectMessageParams(body, {
          channel: "telegram",
          senderId: "123456",
          originatingTo: "telegram:-100200300",
        });
        ownerInGroup.ctx.ChatType = "group";
        ownerInGroup.isGroup = true;

        const discordGuildChannel = createDiscordParams(body);
        discordGuildChannel.command.senderIsOwner = true;

        const ircDm = createOwnerDirectMessageParams(body, {
          channel: "irc",
          senderId: "nick-1",
          originatingTo: "irc:nick-1",
        });

        const nonOwnerInternal = createOperatorParams(body);
        nonOwnerInternal.ctx.GatewayClientScopes = ["operator.write"];
        nonOwnerInternal.command.senderIsOwner = false;
        nonOwnerInternal.command.ownerAuthoritySource = "none";

        expect(await handleAcpCommand(ownerInGroup, true)).toEqual({ shouldContinue: false });

        // Each reads the refusal of the first gate that stops it: the owner gate, then (IRC) the diagnostic gate.
        for (const [params, refusal] of [
          [contactDm, `Only the owner can run ${body} here.`],
          [discordGuildChannel, `Only the owner can run ${body} in the web app.`],
          [ircDm, "operator"],
          [nonOwnerInternal, `${body} requires operator.admin.`],
        ] as const) {
          const result = await handleAcpCommand(params, true);
          expect(result?.shouldContinue).toBe(false);
          expect(result?.reply?.text).not.toContain(heading);
          expect(result?.reply?.text).toContain(refusal);
        }
      },
    );

    it.each(DIAGNOSTIC_ACTIONS)(
      "refuses /acp %s from an outside app on the internal channel",
      async (_action, body, heading) => {
        const params = buildCommandTestParams(body, baseCfg, {
          Provider: INTERNAL_MESSAGE_CHANNEL,
          Surface: INTERNAL_MESSAGE_CHANNEL,
          OriginatingChannel: INTERNAL_MESSAGE_CHANNEL,
          OriginatingTo: "webchat:conversation-1",
          GatewayClientScopes: ["operator.write"],
          InputProvenance: { kind: "external_user", sourceChannel: "arc-app", origin: "api" },
          SenderIsApp: true,
        });
        params.command.channel = INTERNAL_MESSAGE_CHANNEL;
        params.command.isAuthorizedSender = true;
        params.command.senderIsOwner = false;
        const result = await handleAcpCommand(params, true);
        expect(result?.shouldContinue).toBe(false);
        expect(result?.reply?.text ?? "").not.toContain(heading);
      },
    );
  });
});
