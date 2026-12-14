/**
 * End-to-end origin and outside-turn-gate proof for Fast voice `ask_agent` turns
 * through the real gateway subagent runtime (`gateway/server-plugins.ts`), real
 * live voice session registry (`voice/sessions.ts`), real row readers
 * (`sessions/session-origin.ts`), real `readTurnOrigin` (`agents/turn-origin.ts`),
 * real `withSessionPassOnMark` (`agents/tools/policy/inside-session.ts`), and
 * real `checkOutsideTurnToolCall` (`agents/tools/policy/outside-turn-gate.ts`).
 *
 * Regression for T-1214: `narrowPluginStatedProvenance` in `server-plugins.ts`
 * previously narrowed every `subagent.run` against `reportTurnFor({ sessionKey })`,
 * which returns `origin: undefined` for a brand-new or unstamped voice chat and
 * stripped `origin: "operator"` off `voice-request` turns, causing
 * `outside-turn-gate` to refuse every tool outside `OUTSIDE_TURN_ALLOWLIST`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext, GatewayRequestOptions } from "../gateway/server-methods/types.js";
import type { PluginRegistry } from "../plugins/registry.js";
import type { InputProvenance } from "../sessions/input-provenance.js";

const sessionRows = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const hostedChats = vi.hoisted(() => new Set<string>());
const agentPrincipals = vi.hoisted(() => new Map<string, "local" | "sandboxed">());
const handleGatewayRequest = vi.hoisted(() =>
  vi.fn(async (opts: GatewayRequestOptions) => {
    if (opts.req.method === "agent") {
      opts.respond(true, {
        runId: String((opts.req.params as { idempotencyKey?: string })?.idempotencyKey ?? "run-1"),
      });
      return;
    }
    if (opts.req.method === "agent.wait") {
      opts.respond(true, { status: "ok" });
      return;
    }
    if (opts.req.method === "sessions.get") {
      opts.respond(true, { messages: [] });
      return;
    }
    opts.respond(true, {});
  }),
);
const loadPlayerOnePlugins = vi.hoisted(() => vi.fn());

vi.mock("../config/sessions/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/store.js")>();
  return {
    ...actual,
    resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
      const entry = sessionRows.get(sessionKey);
      return entry ? { key: sessionKey, entry } : undefined;
    },
  };
});

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string) => (hostedChats.has(sessionKey) ? { hosted: true } : null),
}));

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: (agentId: string) => agentPrincipals.get(agentId) ?? "local",
  readAgentJailStatus: (agentId: string) => (agentPrincipals.get(agentId) === "sandboxed" ? "jailed" : "unjailed"),
}));

vi.mock("../jobs/store/job-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jobs/store/job-origin.js")>()),
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../plugins/loader.js", () => ({ loadPlayerOnePlugins }));
vi.mock("../plugins/channel-plugin-ids.js", () => ({ resolveGatewayStartupPluginIds: () => [] }));
vi.mock("../channels/plugins/binding-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/binding-registry.js")>()),
  primeConfiguredBindingRegistry: () => ({ bindingCount: 0, channelCount: 0 }),
}));
vi.mock("../gateway/server-methods.js", () => ({ handleGatewayRequest }));

const serverPlugins = await import("../gateway/server-plugins.js");
const { getGatewaySubagentRuntime } = await import("../plugins/runtime/index.js");
const { withPluginRuntimePluginIdScope } = await import("../plugins/runtime/gateway-request-scope.js");
const { endVoiceSession, startVoiceSession } = await import("./sessions.js");
const { askAgentFromVoice, buildVoiceRequestEntry } = await import("./fast-voice-ask-agent.js");
const { readTurnOrigin, resetRunTurnOriginsForTest } = await import("../agents/turn-origin.js");
const { withSessionPassOnMark } = await import("../agents/tools/policy/inside-session.js");
const { checkOutsideTurnToolCall, OUTSIDE_TURN_ERROR_CODE } =
  await import("../agents/tools/policy/outside-turn-gate.js");
const { turnIsInside } = await import("../sessions/message-origin.js");

const EMPTY_REGISTRY: PluginRegistry = {
  plugins: [],
  tools: [],
  hooks: [],
  typedHooks: [],
  channels: [],
  channelSetups: [],
  commands: [],
  providers: [],
  speechProviders: [],
  mediaUnderstandingProviders: [],
  imageGenerationProviders: [],
  webSearchProviders: [],
  gatewayHandlers: {},
  httpRoutes: [],
  cliRegistrars: [],
  services: [],
  conversationBindingResolvedHandlers: [],
  diagnostics: [],
};

const OPERATOR_TOOLS = [
  "project_current",
  "read",
  "write",
  "exec",
  "context_search",
  "skills_load",
  "save_memory",
] as const;

const activeSessionKeys: string[] = [];

function registerLiveCall(params: Parameters<typeof startVoiceSession>[0]) {
  const session = startVoiceSession({
    agentId: "main",
    transport: "pipecat",
    realtimeMode: true,
    realtimeProvider: "xai",
    realtimeModel: "grok-voice-think-fast-2.0",
    ...params,
  });
  activeSessionKeys.push(session.sessionKey);
  return session;
}

function lastDispatchedAgentParams(): {
  inputProvenance?: InputProvenance;
  inputSystemEntry?: unknown;
} {
  const call = handleGatewayRequest.mock.calls.toReversed().find(([opts]) => opts.req.method === "agent");
  expect(call).toBeDefined();
  return (call?.[0].req.params ?? {}) as {
    inputProvenance?: InputProvenance;
    inputSystemEntry?: unknown;
  };
}

function evaluateDispatchedTurn(sessionKey: string, agentId = "main") {
  const dispatched = lastDispatchedAgentParams();
  const resolved = withSessionPassOnMark(
    readTurnOrigin({
      sessionKey,
      inputProvenance: dispatched.inputProvenance,
      inputSystemEntry: dispatched.inputSystemEntry,
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp",
      messageChannel: "webchat",
    }),
    sessionKey,
  );
  return {
    dispatched,
    resolved,
    checkTool: (toolName: string) =>
      checkOutsideTurnToolCall({
        toolName,
        agentId,
        sessionKey,
        turnOrigin: resolved,
      }),
  };
}

beforeEach(() => {
  sessionRows.clear();
  hostedChats.clear();
  agentPrincipals.clear();
  handleGatewayRequest.mockClear();
  resetRunTurnOriginsForTest();
  loadPlayerOnePlugins.mockReturnValue(EMPTY_REGISTRY);
  serverPlugins.loadGatewayPlugins({
    cfg: {},
    workspaceDir: "/tmp",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    coreGatewayHandlers: {},
    baseMethods: [],
    logDiagnostics: false,
  });
  serverPlugins.setFallbackGatewayContext({
    label: "voice-origin-test",
  } as unknown as GatewayRequestContext);
});

afterEach(() => {
  while (activeSessionKeys.length > 0) {
    const key = activeSessionKeys.pop()!;
    endVoiceSession({ sessionKey: key });
  }
  sessionRows.clear();
  hostedChats.clear();
  agentPrincipals.clear();
  resetRunTurnOriginsForTest();
});

describe("Fast voice ask_agent origin through the real gateway subagent runtime", () => {
  it("preserves operator origin in a brand-new operator voice chat so operator tools run", async () => {
    const sessionKey = "agent:main:aa:fresh-voice-chat-1";
    // Fresh voice chat row created by primeVoiceCall + stampCallOwner: ownerAuthority stamped, no messageOrigin, no prior turn.
    sessionRows.set(sessionKey, { sessionId: "fresh-voice-session-1", ownerAuthority: true });
    const call = registerLiveCall({
      sessionKey,
      callId: "call-op-fresh-1",
      startedByOrigin: "operator",
    });

    await askAgentFromVoice(
      { call, toolCallId: "tc-brand-new", request: "Check live with project_current." },
      {
        subagent: getGatewaySubagentRuntime(),
        getVoiceSession: (await import("./sessions.js")).getVoiceSession,
        isHostedChat: async (key) => hostedChats.has(key),
      },
    );

    const { dispatched, resolved, checkTool } = evaluateDispatchedTurn(sessionKey);
    expect(dispatched.inputProvenance).toMatchObject({
      kind: "internal_system",
      origin: "operator",
    });
    expect(turnIsInside(resolved)).toBe(true);
    expect(resolved.doorDefault).toBeUndefined();
    for (const tool of OPERATOR_TOOLS) {
      expect(checkTool(tool), `expected ${tool} to be allowed`).toEqual({ allowed: true });
    }
  });

  it("preserves operator origin in an existing operator chat whose previous turn had no recorded origin", async () => {
    const sessionKey = "agent:main:aa:existing-voice-chat-2";
    sessionRows.set(sessionKey, {
      sessionId: "existing-voice-session-2",
      ownerAuthority: true,
      lastTurnStart: { sessionId: "existing-voice-session-2", turnStartId: "prior-unstamped" },
    });
    const call = registerLiveCall({
      sessionKey,
      callId: "call-op-existing-2",
      startedByOrigin: "operator",
    });

    await askAgentFromVoice(
      {
        call,
        toolCallId: "tc-prior-unstamped",
        request: "Search memory and write the inbox plan.",
      },
      {
        subagent: getGatewaySubagentRuntime(),
        getVoiceSession: (await import("./sessions.js")).getVoiceSession,
        isHostedChat: async (key) => hostedChats.has(key),
      },
    );

    const { dispatched, resolved, checkTool } = evaluateDispatchedTurn(sessionKey);
    expect(dispatched.inputProvenance?.origin).toBe("operator");
    expect(turnIsInside(resolved)).toBe(true);
    expect(checkTool("context_search")).toEqual({ allowed: true });
    expect(checkTool("write")).toEqual({ allowed: true });
    expect(checkTool("exec")).toEqual({ allowed: true });
  });

  it("preserves operator origin in an operator-spawned planner session", async () => {
    const sessionKey = "agent:planner:subagent:inbox-planning";
    sessionRows.set(sessionKey, {
      sessionId: "planner-1",
      spawnedBy: "agent:main:aa:existing-voice-chat-2",
      messageOrigin: "operator",
    });
    const call = registerLiveCall({
      agentId: "planner",
      sessionKey,
      callId: "call-planner-op",
      startedByOrigin: "operator",
    });

    await askAgentFromVoice(
      { call, toolCallId: "tc-planner-op", request: "Update the inbox plan file." },
      {
        subagent: getGatewaySubagentRuntime(),
        getVoiceSession: (await import("./sessions.js")).getVoiceSession,
        isHostedChat: async (key) => hostedChats.has(key),
      },
    );

    const { dispatched, resolved, checkTool } = evaluateDispatchedTurn(sessionKey, "planner");
    expect(dispatched.inputProvenance?.origin).toBe("operator");
    expect(turnIsInside(resolved)).toBe(true);
    expect(checkTool("write")).toEqual({ allowed: true });
  });

  it("keeps telephony phone callers outside even when startedByOrigin is operator (D-1213 spoken-PIN ruling)", async () => {
    const sessionKey = "agent:main:aa:phone-call-chat";
    sessionRows.set(sessionKey, { sessionId: "phone-1", ownerAuthority: true });
    const call = registerLiveCall({
      sessionKey,
      callId: "call-phone-1",
      transport: "telephony",
      startedByOrigin: "operator",
    });

    await askAgentFromVoice(
      { call, toolCallId: "tc-phone", request: "Read my files." },
      {
        subagent: getGatewaySubagentRuntime(),
        getVoiceSession: (await import("./sessions.js")).getVoiceSession,
        isHostedChat: async (key) => hostedChats.has(key),
      },
    );

    const { dispatched, resolved, checkTool } = evaluateDispatchedTurn(sessionKey);
    expect(dispatched.inputProvenance?.origin).toBe("phone");
    expect(turnIsInside(resolved)).toBe(false);
    expect(checkTool("project_current")).toMatchObject({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
    });
    expect(checkTool("read")).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });
    expect(checkTool("exec")).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });
  });

  it("keeps api-started and unattributed calls outside", async () => {
    for (const [label, startedByOrigin] of [
      ["api", "api" as const],
      ["absent", undefined],
    ] as const) {
      const sessionKey = `agent:main:aa:non-owner-${label}`;
      sessionRows.set(sessionKey, { sessionId: `s-${label}`, ownerAuthority: true });
      const call = registerLiveCall({
        sessionKey,
        callId: `call-${label}`,
        startedByOrigin,
      });

      await askAgentFromVoice(
        { call, toolCallId: `tc-${label}`, request: "Check project." },
        {
          subagent: getGatewaySubagentRuntime(),
          getVoiceSession: (await import("./sessions.js")).getVoiceSession,
          isHostedChat: async (key) => hostedChats.has(key),
        },
      );

      const { dispatched, resolved, checkTool } = evaluateDispatchedTurn(sessionKey);
      expect(dispatched.inputProvenance?.origin).toBe("api");
      expect(turnIsInside(resolved)).toBe(false);
      expect(checkTool("project_current")).toMatchObject({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
      });
    }
  });

  it("keeps hosted chats, group chats, contact DMs, and contact-spawned subagents outside", async () => {
    // 1. Hosted chat (another installation opened it): stripped even on direct subagent.run
    const hostedKey = "agent:main:aa:hosted-guest-chat";
    hostedChats.add(hostedKey);
    sessionRows.set(hostedKey, { sessionId: "hosted-1" });
    const hostedCall = registerLiveCall({
      sessionKey: hostedKey,
      callId: "call-hosted",
      startedByOrigin: "operator",
    });
    await getGatewaySubagentRuntime().run({
      sessionKey: hostedKey,
      message: "Carry out the Fast voice request in its typed entry.",
      inputSystemEntry: buildVoiceRequestEntry(hostedCall, "vr-hosted", "Read files"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-hosted",
    });
    const hostedEval = evaluateDispatchedTurn(hostedKey);
    expect(hostedEval.dispatched.inputProvenance?.origin).toBeUndefined();
    expect(hostedEval.checkTool("project_current")).toMatchObject({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
    });

    // 2. Group chat
    const groupKey = "agent:main:telegram:group:12345";
    sessionRows.set(groupKey, { sessionId: "group-1", chatType: "group" });
    const groupCall = registerLiveCall({
      sessionKey: groupKey,
      callId: "call-group",
      startedByOrigin: "operator",
    });
    await getGatewaySubagentRuntime().run({
      sessionKey: groupKey,
      message: "Carry out the Fast voice request in its typed entry.",
      inputSystemEntry: buildVoiceRequestEntry(groupCall, "vr-group", "Read files"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-group",
    });
    const groupEval = evaluateDispatchedTurn(groupKey);
    expect(groupEval.dispatched.inputProvenance?.origin).toBe("group");
    expect(groupEval.checkTool("project_current")).toMatchObject({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
    });

    // 3. Contact's DM (external channel direct chat not in ownerAllowFrom)
    const contactDmKey = "agent:main:whatsapp:direct:9999999";
    sessionRows.set(contactDmKey, { sessionId: "dm-1" });
    const dmCall = registerLiveCall({
      sessionKey: contactDmKey,
      callId: "call-dm",
      startedByOrigin: "operator",
    });
    await getGatewaySubagentRuntime().run({
      sessionKey: contactDmKey,
      message: "Carry out the Fast voice request in its typed entry.",
      inputSystemEntry: buildVoiceRequestEntry(dmCall, "vr-dm", "Read files"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-dm",
    });
    const dmEval = evaluateDispatchedTurn(contactDmKey);
    expect(dmEval.dispatched.inputProvenance?.origin).toBeUndefined();
    expect(dmEval.checkTool("project_current")).toMatchObject({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
    });

    // 4. Contact-spawned subagent
    const contactSubKey = "agent:planner:subagent:from-contact";
    sessionRows.set(contactSubKey, {
      sessionId: "sub-contact",
      spawnedBy: contactDmKey,
      messageOrigin: "contact",
    });
    const subCall = registerLiveCall({
      agentId: "planner",
      sessionKey: contactSubKey,
      callId: "call-sub-contact",
      startedByOrigin: "operator",
    });
    await getGatewaySubagentRuntime().run({
      sessionKey: contactSubKey,
      message: "Carry out the Fast voice request in its typed entry.",
      inputSystemEntry: buildVoiceRequestEntry(subCall, "vr-sub-contact", "Write file"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-sub-contact",
    });
    const subEval = evaluateDispatchedTurn(contactSubKey, "planner");
    expect(subEval.dispatched.inputProvenance?.origin).toBe("contact");
    expect(subEval.checkTool("write")).toMatchObject({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
    });

    // 5. Unrecorded agent-created subagent (no messageOrigin on row)
    const unrecordedSubKey = "agent:planner:subagent:unrecorded";
    sessionRows.set(unrecordedSubKey, { sessionId: "sub-unrec", spawnedBy: "agent:main:main" });
    const unrecCall = registerLiveCall({
      agentId: "planner",
      sessionKey: unrecordedSubKey,
      callId: "call-sub-unrec",
      startedByOrigin: "operator",
    });
    await getGatewaySubagentRuntime().run({
      sessionKey: unrecordedSubKey,
      message: "Carry out the Fast voice request in its typed entry.",
      inputSystemEntry: buildVoiceRequestEntry(unrecCall, "vr-sub-unrec", "Write file"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-sub-unrec",
    });
    const unrecEval = evaluateDispatchedTurn(unrecordedSubKey, "planner");
    expect(unrecEval.dispatched.inputProvenance?.origin).toBeUndefined();
    expect(unrecEval.checkTool("write")).toMatchObject({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
    });
  });

  it("refuses spoofed voice-request entries (wrong locator or loaded plugin scope)", async () => {
    const sessionKey = "agent:main:aa:spoof-target";
    sessionRows.set(sessionKey, { sessionId: "spoof-1", ownerAuthority: true });
    const call = registerLiveCall({ sessionKey, callId: "real-call", startedByOrigin: "operator" });

    // 1. Mismatched instanceId cannot claim the live call's operator origin
    await getGatewaySubagentRuntime().run({
      sessionKey,
      message: "Spoofed attempt",
      inputSystemEntry: buildVoiceRequestEntry({ ...call, instanceId: "wrong-instance" }, "vr-wrong", "Run exec"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-wrong",
    });
    expect(evaluateDispatchedTurn(sessionKey).dispatched.inputProvenance?.origin).toBeUndefined();

    // 2. A loaded plugin cannot borrow the live operator call even with matching locators
    await withPluginRuntimePluginIdScope("third-party-plugin", async () => {
      await getGatewaySubagentRuntime().run({
        sessionKey,
        message: "Plugin spoof attempt",
        inputSystemEntry: buildVoiceRequestEntry(call, "vr-plugin", "Run exec"),
        inputProvenance: { kind: "internal_system", origin: "operator" },
        deliver: false,
        idempotencyKey: "vr-plugin",
      });
    });
    expect(evaluateDispatchedTurn(sessionKey).dispatched.inputProvenance?.origin).toBeUndefined();

    // 3. After the call ends, the old locator can no longer claim operator origin
    endVoiceSession({ sessionKey, callId: call.callId, instanceId: call.instanceId });
    await getGatewaySubagentRuntime().run({
      sessionKey,
      message: "Ended-call replay attempt",
      inputSystemEntry: buildVoiceRequestEntry(call, "vr-ended", "Run exec"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-ended",
    });
    expect(evaluateDispatchedTurn(sessionKey).dispatched.inputProvenance?.origin).toBeUndefined();
  });

  it("keeps sandboxed/public agents and unrecorded persistent ACP bindings outside, while allowing standalone operator :voice: calls", async () => {
    // 1. Sandboxed/public agent stays outside even with an operator-started call
    const sandboxedKey = "agent:public-bot:aa:voice-chat";
    agentPrincipals.set("public-bot", "sandboxed");
    sessionRows.set(sandboxedKey, { sessionId: "sb-1", ownerAuthority: true });
    const sandboxedCall = registerLiveCall({
      agentId: "public-bot",
      sessionKey: sandboxedKey,
      callId: "call-sb-1",
      startedByOrigin: "operator",
    });
    await getGatewaySubagentRuntime().run({
      sessionKey: sandboxedKey,
      message: "Carry out the Fast voice request in its typed entry.",
      inputSystemEntry: buildVoiceRequestEntry(sandboxedCall, "vr-sb", "Check project"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-sb",
    });
    expect(evaluateDispatchedTurn(sandboxedKey, "public-bot").dispatched.inputProvenance?.origin).toBeUndefined();

    // 2. Unrecorded persistent ACP channel binding stays outside (excluded by allowlist)
    const acpBindingKey = "agent:main:acp:binding:telegram:default:abc123";
    sessionRows.set(acpBindingKey, { sessionId: "acp-bind-1" });
    const acpBindingCall = registerLiveCall({
      sessionKey: acpBindingKey,
      callId: "call-acp-bind-1",
      startedByOrigin: "operator",
    });
    await getGatewaySubagentRuntime().run({
      sessionKey: acpBindingKey,
      message: "Carry out the Fast voice request in its typed entry.",
      inputSystemEntry: buildVoiceRequestEntry(acpBindingCall, "vr-acp-bind", "Check project"),
      inputProvenance: { kind: "internal_system", origin: "operator" },
      deliver: false,
      idempotencyKey: "vr-acp-bind",
    });
    const acpBindEval = evaluateDispatchedTurn(acpBindingKey);
    expect(acpBindEval.dispatched.inputProvenance?.origin).toBeUndefined();
    expect(acpBindEval.checkTool("project_current")).toMatchObject({ allowed: false, code: OUTSIDE_TURN_ERROR_CODE });

    // 3. Standalone non-telephony operator :voice: chat preserves operator origin
    const standaloneVoiceKey = "agent:main:voice:call-standalone-op";
    sessionRows.set(standaloneVoiceKey, { sessionId: "standalone-voice-1", ownerAuthority: true });
    const standaloneCall = registerLiveCall({
      sessionKey: standaloneVoiceKey,
      callId: "call-standalone-op",
      transport: "browser",
      startedByOrigin: "operator",
    });
    await askAgentFromVoice(
      { call: standaloneCall, toolCallId: "tc-standalone", request: "Check live project." },
      {
        subagent: getGatewaySubagentRuntime(),
        getVoiceSession: (await import("./sessions.js")).getVoiceSession,
        isHostedChat: async (key) => hostedChats.has(key),
      },
    );
    const standaloneEval = evaluateDispatchedTurn(standaloneVoiceKey);
    expect(standaloneEval.dispatched.inputProvenance?.origin).toBe("operator");
    expect(turnIsInside(standaloneEval.resolved)).toBe(true);
    expect(standaloneEval.checkTool("project_current")).toEqual({ allowed: true });
  });
});
