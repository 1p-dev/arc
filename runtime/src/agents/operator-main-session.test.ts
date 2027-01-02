import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";

const mockState = vi.hoisted(() => ({
  jailed: new Set<string>(),
  principal: new Map<string, "local" | "sandboxed" | "none">(),
  hosted: new Set<string>(),
  contacts: new Set<string>(),
  throwHosted: false,
}));

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string) => {
    if (mockState.throwHosted) {
      throw new Error("hosted store unreadable");
    }
    return mockState.hosted.has(sessionKey) ? ({ conversationId: "hosted-conv" } as never) : null;
  },
}));

vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined, opts?: { sessionKey?: string | null }) =>
    Boolean(agentId && (mockState.jailed.has(agentId) || (opts?.sessionKey && mockState.jailed.has(opts.sessionKey)))),
  resolveAgentLocalResourcePrincipal: (agentId: string | null | undefined, opts?: { sessionKey?: string | null }) =>
    (opts?.sessionKey ? mockState.principal.get(opts.sessionKey) : undefined) ??
    (agentId ? mockState.principal.get(agentId) : undefined) ??
    "local",
}));

vi.mock("./tools/policy/inside-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/policy/inside-session.js")>()),
  isContactsChat: (sessionKey: string) => mockState.contacts.has(sessionKey),
}));

const { isInsideRuntimeMainSessionTrigger, isOperatorMainSessionForOwnerAuthority } =
  await import("./operator-main-session.js");

const BASE_CFG: PlayerOneConfig = {
  agents: {
    list: [{ id: "main", default: true }, { id: "ops" }],
  },
  session: {
    dmScope: "per-channel-peer",
  },
};

function makeEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "sess-1",
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSystemEntry(type: InputSystemEntry["type"]): InputSystemEntry {
  return {
    type,
    text: "system event",
    idempotencyKey: `sys-${type}`,
  };
}

beforeEach(() => {
  mockState.jailed.clear();
  mockState.principal.clear();
  mockState.hosted.clear();
  mockState.contacts.clear();
  mockState.throwHosted = false;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("isOperatorMainSessionForOwnerAuthority", () => {
  it("admits unstamped and operator-stamped local operator main sessions", () => {
    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:main:main",
      }),
    ).toBe(true);

    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:ops:main",
        entry: makeEntry(),
      }),
    ).toBe(true);

    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:ops:main",
        entry: makeEntry({ messageOrigin: "operator" }),
      }),
    ).toBe(true);

    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: { ...BASE_CFG, session: { dmScope: "per-channel-peer", mainKey: "primary" } },
        sessionKey: "agent:ops:primary",
      }),
    ).toBe(true);
  });

  it("admits isolated sentry sessions paired with a verified local operator main session", () => {
    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:main:main",
        entry: makeEntry(),
        isolatedSessionKey: "agent:main:main:sentry",
        isolatedEntry: makeEntry({ sessionId: "sess-sentry" }),
      }),
    ).toBe(true);
  });

  it("refuses session.dmScope=main where contacts share main", () => {
    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: { ...BASE_CFG, session: { dmScope: "main" } },
        sessionKey: "agent:main:main",
        entry: makeEntry({ messageOrigin: "operator" }),
      }),
    ).toBe(false);
  });

  it.each([
    "global",
    "agent:main:aa:11111111-1111-4111-8111-111111111111",
    "agent:main:dashboard:22222222-2222-4222-8222-222222222222",
    "agent:main:webchat:default",
    "agent:main:subagent:helper-1",
    "agent:main:acp:33333333-3333-4333-8333-333333333333",
    "agent:main:a2a:0123456789abcdef",
    "agent:main:telegram:direct:12345",
    "agent:main:telegram:group:67890",
    "agent:main:voice:44444444-4444-4444-8444-444444444444",
    "agent:main:cron:job-1",
    "agent:main:hook:ingress",
    "agent:main:software:chat-1",
    "agent:main:custom-key",
  ])("refuses non-main key %s", (sessionKey) => {
    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey,
      }),
    ).toBe(false);
  });

  it.each(["contact", "direct", "group", "phone", "hook", "cron", "api", "remote", "trusted"] as const)(
    "refuses a main row stamped with outside messageOrigin=%s",
    (messageOrigin) => {
      expect(
        isOperatorMainSessionForOwnerAuthority({
          cfg: BASE_CFG,
          sessionKey: "agent:ops:main",
          entry: makeEntry({ messageOrigin }),
        }),
      ).toBe(false);
    },
  );

  it("refuses hosted, shared, contact, agent-created, and externally started main rows", () => {
    mockState.hosted.add("agent:ops:main");
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: BASE_CFG, sessionKey: "agent:ops:main" })).toBe(false);
    mockState.hosted.clear();

    mockState.contacts.add("agent:ops:main");
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: BASE_CFG, sessionKey: "agent:ops:main" })).toBe(false);
    mockState.contacts.clear();

    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:ops:main",
        entry: makeEntry({ chatType: "group" }),
      }),
    ).toBe(false);

    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:ops:main",
        entry: makeEntry({ startedBy: "mcp:key-1" }),
      }),
    ).toBe(false);

    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:ops:main",
        entry: makeEntry({ spawnedBy: "agent:main:main" }),
      }),
    ).toBe(false);
  });

  it("refuses sandboxed, jailed, remote, and non-main-sandboxed isolated sentry sessions", () => {
    const sandboxedCfg: PlayerOneConfig = {
      agents: {
        defaults: { sandbox: { mode: "all" } },
        list: [{ id: "main", default: true }],
      },
      session: { dmScope: "per-channel-peer" },
    };
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: sandboxedCfg, sessionKey: "agent:main:main" })).toBe(false);

    const nonMainSandboxCfg: PlayerOneConfig = {
      agents: {
        defaults: { sandbox: { mode: "non-main" } },
        list: [{ id: "main", default: true }],
      },
      session: { dmScope: "per-channel-peer" },
    };
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: nonMainSandboxCfg, sessionKey: "agent:main:main" })).toBe(
      true,
    );
    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: nonMainSandboxCfg,
        sessionKey: "agent:main:main",
        isolatedSessionKey: "agent:main:main:sentry",
      }),
    ).toBe(false);

    mockState.jailed.add("ops");
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: BASE_CFG, sessionKey: "agent:ops:main" })).toBe(false);
    mockState.jailed.clear();

    mockState.principal.set("ops", "none");
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: BASE_CFG, sessionKey: "agent:ops:main" })).toBe(false);
    mockState.principal.clear();

    const importedCfg: PlayerOneConfig = {
      agents: {
        list: [{ id: "remote-agent", runtime: { type: "a2a" } as never }],
      },
      session: { dmScope: "per-channel-peer" },
    };
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: importedCfg, sessionKey: "agent:remote-agent:main" })).toBe(
      false,
    );
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: BASE_CFG, sessionKey: "agent:passthrough:main" })).toBe(false);
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: BASE_CFG, sessionKey: "agent:engram:main" })).toBe(false);
  });

  it("refuses isolated sentry mismatches, outside isolated origins, and store errors", () => {
    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:main:main",
        isolatedSessionKey: "agent:ops:main:sentry",
      }),
    ).toBe(false);

    expect(
      isOperatorMainSessionForOwnerAuthority({
        cfg: BASE_CFG,
        sessionKey: "agent:main:main",
        isolatedSessionKey: "agent:main:main:sentry",
        isolatedEntry: makeEntry({ messageOrigin: "api" }),
      }),
    ).toBe(false);

    mockState.throwHosted = true;
    expect(isOperatorMainSessionForOwnerAuthority({ cfg: BASE_CFG, sessionKey: "agent:main:main" })).toBe(false);
  });
});

describe("isInsideRuntimeMainSessionTrigger", () => {
  it("admits operator-origin inter_session turns and job callbacks", () => {
    expect(
      isInsideRuntimeMainSessionTrigger({
        declaredInputProvenance: {
          kind: "inter_session",
          sourceTool: "teammate",
          origin: "operator",
        },
      }),
    ).toBe(true);

    for (const type of ["job-completion", "job-cancelled", "job-cancelled-stop"] as const) {
      expect(
        isInsideRuntimeMainSessionTrigger({
          declaredInputProvenance: {
            kind: "internal_system",
            sourceTool: type,
            origin: "operator",
          },
          inputSystemEntry: makeSystemEntry(type),
        }),
      ).toBe(true);
    }

    expect(
      isInsideRuntimeMainSessionTrigger({
        declaredInputProvenance: {
          kind: "internal_system",
          sourceTool: "job-notice",
          origin: "operator",
        },
      }),
    ).toBe(true);
  });

  it("refuses missing or outside origins, external_user/remote_peer turns, and non-job system entries", () => {
    const cases: Array<{
      declaredInputProvenance?: InputProvenance;
      inputSystemEntry?: InputSystemEntry;
    }> = [
      {},
      { declaredInputProvenance: { kind: "inter_session", sourceTool: "teammate" } },
      { declaredInputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "direct" } },
      { declaredInputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "hook" } },
      { declaredInputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "trusted" } },
      { declaredInputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" } },
      { declaredInputProvenance: { kind: "remote_peer", sourceChannel: "mcp", origin: "operator" } },
      {
        declaredInputProvenance: { kind: "internal_system", sourceTool: "acp-progress", origin: "operator" },
        inputSystemEntry: makeSystemEntry("acp-progress"),
      },
      {
        declaredInputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: "operator" },
        inputSystemEntry: makeSystemEntry("timer-callback"),
      },
      {
        declaredInputProvenance: { kind: "internal_system", sourceTool: "job-completion", origin: "operator" },
      },
      {
        declaredInputProvenance: { kind: "internal_system", sourceTool: "job-completion", origin: "operator" },
        inputSystemEntry: makeSystemEntry("acp-progress"),
      },
      {
        declaredInputProvenance: { kind: "internal_system", sourceTool: "job-completion", origin: "contact" },
        inputSystemEntry: makeSystemEntry("job-completion"),
      },
      {
        declaredInputProvenance: { kind: "internal_system", sourceTool: "job-notice", origin: "operator" },
        inputSystemEntry: makeSystemEntry("acp-progress"),
      },
      {
        declaredInputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "operator" },
        inputSystemEntry: makeSystemEntry("acp-progress"),
      },
      {
        declaredInputProvenance: {
          kind: "inter_session",
          sourceTool: "teammate",
          origin: "operator",
          ownerAuthorityWithheld: true,
        },
      },
      {
        declaredInputProvenance: {
          kind: "internal_system",
          sourceTool: "job-completion",
          origin: "operator",
          ownerAuthorityWithheld: true,
        },
        inputSystemEntry: makeSystemEntry("job-completion"),
      },
      {
        declaredInputProvenance: {
          kind: "inter_session",
          sourceTool: "teammate",
          origin: "operator",
          scheduledJobMakers: { "job-group": { makerSessionKey: "agent:main:telegram:group:123" } },
        },
      },
      {
        declaredInputProvenance: {
          kind: "internal_system",
          sourceTool: "job-notice",
          origin: "operator",
          scheduledJobMakers: { "job-a2a": { makerSessionKey: "agent:main:a2a:0123456789abcdef" } },
        },
      },
    ];

    for (const testCase of cases) {
      expect(isInsideRuntimeMainSessionTrigger(testCase)).toBe(false);
    }

    mockState.hosted.add("agent:main:hosted-maker");
    expect(
      isInsideRuntimeMainSessionTrigger({
        declaredInputProvenance: {
          kind: "inter_session",
          sourceTool: "teammate",
          origin: "operator",
          scheduledJobMakers: { "job-hosted": { makerSessionKey: "agent:main:hosted-maker" } },
        },
      }),
    ).toBe(false);
    mockState.hosted.clear();

    mockState.contacts.add("agent:main:telegram:direct:99999");
    expect(
      isInsideRuntimeMainSessionTrigger({
        declaredInputProvenance: {
          kind: "inter_session",
          sourceTool: "teammate",
          origin: "operator",
          scheduledJobMakers: { "job-contact": { makerSessionKey: "agent:main:telegram:direct:99999" } },
        },
      }),
    ).toBe(false);
    mockState.contacts.clear();

    mockState.throwHosted = true;
    expect(
      isInsideRuntimeMainSessionTrigger({
        declaredInputProvenance: {
          kind: "inter_session",
          sourceTool: "teammate",
          origin: "operator",
          scheduledJobMakers: { "job-err": { makerSessionKey: "agent:main:main" } },
        },
      }),
    ).toBe(false);
    mockState.throwHosted = false;

    expect(
      isInsideRuntimeMainSessionTrigger({
        declaredInputProvenance: {
          kind: "inter_session",
          sourceTool: "teammate",
          origin: "operator",
          scheduledJobMakers: { "job-ok": { makerSessionKey: "agent:main:main" } },
        },
      }),
    ).toBe(true);
  });
});
