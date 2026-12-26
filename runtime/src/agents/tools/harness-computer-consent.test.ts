import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineRecord } from "../../machines/types.js";
import type { OrdinaryComputerConsentOpsDeps } from "../agent-harness/ordinary-computer-consent-ops.js";
import {
  grantOrdinaryHarnessComputerConsent,
  hasOrdinaryHarnessComputerConsent,
} from "../agent-harness/ordinary-computer-consent.js";
import { clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import {
  carryShareMemberWordsOver,
  followOperatorWords,
  followShareMemberWords,
  resetShareMemberTurnsForTest,
} from "../share-member-turn.js";
import {
  createHarnessComputerConsentTool,
  HARNESS_COMPUTER_CONSENT_TOOL_NAME,
  type HarnessComputerConsentToolContext,
} from "./harness-computer-consent.js";
import {
  COORDINATOR_TOOLS,
  MAIN_EXTRA_TOOLS,
  SANDBOX_BUILTINS,
  SUPPORT_TOOLS,
  WORKER_TOOLS,
} from "./policy/agent-groups-access.js";
import { TOOLS_PROVISIONING } from "./policy/agent-tool-groups.js";
import { OUTSIDE_TURN_ALLOWLIST } from "./policy/outside-turn-gate.js";
import { isOwnerOnlyToolName } from "./policy/owner-only.js";
import { TOOL_SUMMARIES } from "./registry/tool-summaries.js";

const MAIN_SESSION = "agent:main:chat:11111111-1111-4111-8111-111111111111";
type EndSessionsFn = NonNullable<OrdinaryComputerConsentOpsDeps["endSessions"]>;

function parseResult(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("harness_computer_consent tool", () => {
  const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  let tmpDir: string;
  let consentFile: string;
  let endSessions: ReturnType<typeof vi.fn<EndSessionsFn>>;
  let machines: Record<string, MachineRecord>;

  function makeOwnerCtx(overrides: Partial<HarnessComputerConsentToolContext> = {}): HarnessComputerConsentToolContext {
    return {
      agentId: "main",
      sessionKey: MAIN_SESSION,
      sessionId: "sid-main-owner-1",
      runId: "run-owner-1",
      senderIsOwner: true,
      sandboxed: false,
      operatorDeviceTurn: {
        sessionKey: MAIN_SESSION,
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
      messageChannel: "webchat",
      ownerAuthoritySource: "connection",
      primaryOperatorTurn: true,
      inputProvenanceKind: "external_user",
      telephonyTurn: false,
      opsDeps: {
        filePath: consentFile,
        readMachine: (name) => machines[name],
        endSessions: (params) => endSessions(params),
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-consent-tool-"));
    consentFile = path.join(tmpDir, "ordinary-harness-computer-consent.json");
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(tmpDir, "1p.json");
    fs.writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH,
      JSON.stringify({
        agents: {
          list: [{ id: "main" }, { id: "scout" }, { id: "writer" }, { id: "public-bot", sandbox: { mode: "all" } }],
        },
      }),
      "utf8",
    );
    invalidateAgentLocalResourcePrincipalCache();
    endSessions = vi.fn<EndSessionsFn>(async () => 1);
    machines = {
      "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-1", setup: [], notes: "" },
      "lab-mac": { name: "lab-mac", kind: "sidekick", nodeId: "node-2", setup: [], notes: "" },
    };
  });

  afterEach(() => {
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
    }
    invalidateAgentLocalResourcePrincipalCache();
    resetShareMemberTurnsForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("is owner-only, restricted to main provisioning, excluded from outside/sandbox surfaces, and summarized", () => {
    const tool = createHarnessComputerConsentTool(makeOwnerCtx());
    expect(tool.name).toBe(HARNESS_COMPUTER_CONSENT_TOOL_NAME);
    expect(tool.ownerOnly).toBe(true);
    expect(isOwnerOnlyToolName(HARNESS_COMPUTER_CONSENT_TOOL_NAME)).toBe(true);
    expect(TOOLS_PROVISIONING).toContain(HARNESS_COMPUTER_CONSENT_TOOL_NAME);
    expect(MAIN_EXTRA_TOOLS).toContain(HARNESS_COMPUTER_CONSENT_TOOL_NAME);
    expect(COORDINATOR_TOOLS).not.toContain(HARNESS_COMPUTER_CONSENT_TOOL_NAME);
    expect(WORKER_TOOLS).not.toContain(HARNESS_COMPUTER_CONSENT_TOOL_NAME);
    expect(SUPPORT_TOOLS).not.toContain(HARNESS_COMPUTER_CONSENT_TOOL_NAME);
    expect(SANDBOX_BUILTINS).not.toContain(HARNESS_COMPUTER_CONSENT_TOOL_NAME);
    expect(OUTSIDE_TURN_ALLOWLIST.has(HARNESS_COMPUTER_CONSENT_TOOL_NAME)).toBe(false);
    expect(TOOL_SUMMARIES[HARNESS_COMPUTER_CONSENT_TOOL_NAME]).toBeTruthy();
  });

  it("lists and withdraws consents by pair, by agent, by computer, and by renamed machine fallback, ending live sessions", async () => {
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "node-1",
      machine: "runner-host",
      approvedBy: "operator",
      filePath: consentFile,
    });
    grantOrdinaryHarnessComputerConsent({
      agentId: "writer",
      nodeId: "node-1",
      machine: "runner-host",
      approvedBy: "operator",
      filePath: consentFile,
    });
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "node-2",
      machine: "lab-mac",
      approvedBy: "operator",
      filePath: consentFile,
    });

    const tool = createHarnessComputerConsentTool(makeOwnerCtx());

    const listedAll = parseResult(await tool.execute("c1", { action: "list" }));
    expect(listedAll.status).toBe("ok");
    expect(listedAll.consents).toHaveLength(3);

    const listedByMachine = parseResult(await tool.execute("c2", { action: "list", machine: "runner-host" }));
    expect(listedByMachine.status).toBe("ok");
    expect(listedByMachine.consents).toHaveLength(2);

    // Revoke one (agentId, nodeId) pair.
    const revokedPair = parseResult(await tool.execute("c3", { action: "revoke", agentId: "scout", nodeId: "node-1" }));
    expect(revokedPair).toMatchObject({
      status: "ok",
      agentId: "scout",
      nodeId: "node-1",
      revoked: 1,
      sessionsEnded: 1,
    });
    expect(endSessions).toHaveBeenCalledWith({
      agentId: "scout",
      nodeId: "node-1",
      reason: "ordinary-computer-consent-revoked",
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "node-1", filePath: consentFile })).toBe(
      false,
    );
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "writer", nodeId: "node-1", filePath: consentFile })).toBe(
      true,
    );

    // Revoke all remaining consents on one computer without specifying agentId.
    endSessions.mockClear();
    const revokedComputer = parseResult(await tool.execute("c4", { action: "revoke", machine: "runner-host" }));
    expect(revokedComputer).toMatchObject({
      status: "ok",
      nodeId: "node-1",
      revoked: 1,
      sessionsEnded: 1,
    });
    expect(endSessions).toHaveBeenCalledWith({
      nodeId: "node-1",
      reason: "ordinary-computer-consent-revoked",
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "writer", nodeId: "node-1", filePath: consentFile })).toBe(
      false,
    );

    // Revoke all computers for an agent (here scout on lab-mac) from an owner Telegram DM turn.
    endSessions.mockClear();
    const telegramTool = createHarnessComputerConsentTool(
      makeOwnerCtx({
        messageChannel: "telegram",
        ownerAuthoritySource: "owner-turn",
        primaryOperatorTurn: true,
      }),
    );
    const revokedAgent = parseResult(await telegramTool.execute("c5", { action: "revoke", agentId: "scout" }));
    expect(revokedAgent).toMatchObject({
      status: "ok",
      agentId: "scout",
      revoked: 1,
      sessionsEnded: 1,
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "node-2", filePath: consentFile })).toBe(
      false,
    );
  });

  it("refuses unknown actions, missing revoke target, malformed agentId, and non-matching targets without modifying consents", async () => {
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "node-1",
      machine: "runner-host",
      approvedBy: "operator",
      filePath: consentFile,
    });
    const tool = createHarnessComputerConsentTool(makeOwnerCtx());

    expect(parseResult(await tool.execute("a1", { action: "grant" }))).toMatchObject({
      status: "error",
      error: "invalid_action",
    });
    expect(parseResult(await tool.execute("a2", { action: "revoke" }))).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
    expect(parseResult(await tool.execute("a3", { action: "revoke", agentId: "!!!" }))).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
    expect(
      parseResult(
        await tool.execute("a4", { action: "revoke", agentId: "scout", nodeId: "node-1", machine: "lab-mac" }),
      ),
    ).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
    expect(parseResult(await tool.execute("a5", { action: "revoke", machine: "unknown-box" }))).toMatchObject({
      status: "error",
      error: "machine_not_found",
    });
    expect(endSessions).not.toHaveBeenCalled();
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "node-1", filePath: consentFile })).toBe(true);
  });

  it("refuses non-owner, sandboxed, outside, harness-session, and non-primary-operator turns without modifying consents", async () => {
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "node-1",
      machine: "runner-host",
      approvedBy: "operator",
      filePath: consentFile,
    });

    const blockedBoth: Array<{ label: string; ctx: HarnessComputerConsentToolContext; error: string }> = [
      {
        label: "senderIsOwner false",
        ctx: makeOwnerCtx({ senderIsOwner: false }),
        error: "operator_only",
      },
      {
        label: "sandboxed flag true",
        ctx: makeOwnerCtx({ sandboxed: true }),
        error: "sandboxed_agent",
      },
      {
        label: "sandboxed agent principal",
        ctx: makeOwnerCtx({ agentId: "public-bot" }),
        error: "sandboxed_agent",
      },
      {
        label: "missing agentId",
        ctx: makeOwnerCtx({ agentId: "" }),
        error: "caller_identity_required",
      },
      {
        label: "turn-less call",
        ctx: makeOwnerCtx({ sessionKey: undefined, runId: undefined, operatorDeviceTurn: {} }),
        error: "operator_only",
      },
      {
        label: "contact origin",
        ctx: makeOwnerCtx({
          operatorDeviceTurn: {
            sessionKey: MAIN_SESSION,
            agentId: "main",
            origin: { origin: "contact", passedOn: false },
          },
        }),
        error: "operator_only",
      },
      {
        label: "coding harness session",
        ctx: makeOwnerCtx({
          sessionKey: "agent:main:acp:22222222-2222-4222-8222-222222222222",
          operatorDeviceTurn: {
            sessionKey: "agent:main:acp:22222222-2222-4222-8222-222222222222",
            agentId: "main",
            origin: { origin: "operator", passedOn: false },
          },
        }),
        error: "operator_only",
      },
      {
        label: "shared group chat",
        ctx: makeOwnerCtx({
          sessionKey: "agent:main:telegram:group:-100123",
          operatorDeviceTurn: {
            sessionKey: "agent:main:telegram:group:-100123",
            agentId: "main",
            origin: { origin: "operator", passedOn: false },
          },
        }),
        error: "operator_only",
      },
    ];

    for (const entry of blockedBoth) {
      const tool = createHarnessComputerConsentTool(entry.ctx);
      expect(parseResult(await tool.execute("l", { action: "list" })), `${entry.label} list`).toMatchObject({
        status: "error",
        error: entry.error,
      });
      expect(
        parseResult(await tool.execute("r", { action: "revoke", agentId: "scout", nodeId: "node-1" })),
        `${entry.label} revoke`,
      ).toMatchObject({
        status: "error",
        error: entry.error,
      });
    }

    // Turns with owner flag + inside origin that are NOT the primary operator's own verified message turn
    // cannot withdraw consent (teammates, system/harness notices, cron/heartbeats, phone calls, co-admins).
    const blockedRevokeOnly: Array<{ label: string; ctx: HarnessComputerConsentToolContext }> = [
      { label: "primaryOperatorTurn false", ctx: makeOwnerCtx({ primaryOperatorTurn: false }) },
      { label: "inter_session teammate turn", ctx: makeOwnerCtx({ inputProvenanceKind: "inter_session" }) },
      { label: "internal_system notice turn", ctx: makeOwnerCtx({ inputProvenanceKind: "internal_system" }) },
      { label: "cron channel", ctx: makeOwnerCtx({ messageChannel: "cron" }) },
      { label: "heartbeat channel", ctx: makeOwnerCtx({ messageChannel: "heartbeat" }) },
      { label: "telephony phone call", ctx: makeOwnerCtx({ telephonyTurn: true }) },
      { label: "session-stamp authority source", ctx: makeOwnerCtx({ ownerAuthoritySource: "session-stamp" }) },
      { label: "delegated harness authority source", ctx: makeOwnerCtx({ ownerAuthoritySource: "delegated" }) },
    ];

    for (const entry of blockedRevokeOnly) {
      const tool = createHarnessComputerConsentTool(entry.ctx);
      expect(
        parseResult(await tool.execute("r2", { action: "revoke", agentId: "scout", nodeId: "node-1" })),
        entry.label,
      ).toMatchObject({
        status: "error",
        error: "operator_only",
      });
    }

    expect(endSessions).not.toHaveBeenCalled();
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "node-1", filePath: consentFile })).toBe(true);
  });

  it("refuses list and revoke when share-member words join the turn or a share wake has no operator words yet", async () => {
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "node-1",
      machine: "runner-host",
      approvedBy: "operator",
      filePath: consentFile,
    });

    const sessionId = "sid-shared-main-1";
    const makeHandle = (turnStartId: string): Parameters<typeof setActiveEmbeddedRun>[1] => ({
      queueMessage: async () => {},
      steerCustom: () => ({}),
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
      turnStartId,
    });

    // 1. Steered share-member words into an active primary-operator turn block both list and revoke.
    const memberHandle = makeHandle("turn-share-member-1");
    setActiveEmbeddedRun(sessionId, memberHandle, MAIN_SESSION, "main");
    try {
      const tracker = followShareMemberWords(sessionId);
      tracker.queued();
      tracker.read();
      const tool = createHarnessComputerConsentTool(makeOwnerCtx({ sessionId }));
      expect(parseResult(await tool.execute("sm-list", { action: "list" }))).toMatchObject({
        status: "error",
        error: "share_member_in_turn",
      });
      expect(
        parseResult(await tool.execute("sm-revoke", { action: "revoke", agentId: "scout", nodeId: "node-1" })),
      ).toMatchObject({
        status: "error",
        error: "share_member_in_turn",
      });
    } finally {
      clearActiveEmbeddedRun(sessionId, memberHandle, MAIN_SESSION);
    }

    // 2. A share-wake turn with no typed operator words yet blocks both list and revoke, then allows once operator types.
    const wakeHandle = makeHandle("turn-share-wake-2");
    setActiveEmbeddedRun(sessionId, wakeHandle, MAIN_SESSION, "main");
    try {
      carryShareMemberWordsOver({
        turnStartId: "turn-share-wake-2",
        inputSystemEntry: { type: "share-wake" },
      });
      const tool = createHarnessComputerConsentTool(makeOwnerCtx({ sessionId }));
      expect(parseResult(await tool.execute("sw-list", { action: "list" }))).toMatchObject({
        status: "error",
        error: "share_wake_turn",
      });
      expect(
        parseResult(await tool.execute("sw-revoke", { action: "revoke", agentId: "scout", nodeId: "node-1" })),
      ).toMatchObject({
        status: "error",
        error: "share_wake_turn",
      });
      expect(endSessions).not.toHaveBeenCalled();
      expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "node-1", filePath: consentFile })).toBe(
        true,
      );

      // Once the operator types in the share-wake turn, list and revoke proceed.
      const opWords = followOperatorWords(sessionId);
      opWords.queued();
      opWords.read();
      const listed = parseResult(await tool.execute("sw-list-ok", { action: "list" }));
      expect(listed.status).toBe("ok");
      expect(listed.consents).toHaveLength(1);
      const revoked = parseResult(
        await tool.execute("sw-revoke-ok", { action: "revoke", agentId: "scout", nodeId: "node-1" }),
      );
      expect(revoked).toMatchObject({ status: "ok", agentId: "scout", nodeId: "node-1", revoked: 1, sessionsEnded: 1 });
      expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "node-1", filePath: consentFile })).toBe(
        false,
      );
    } finally {
      clearActiveEmbeddedRun(sessionId, wakeHandle, MAIN_SESSION);
    }
  });
});
