import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { isOutsideTurnForGate } from "../tools/policy/outside-turn-gate.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";

const hoisted = vi.hoisted(() => ({
  warns: [] as string[],
}));

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "agents/team-chat"
        ? { ...logger, warn: (line: string) => void hoisted.warns.push(line) }
        : logger;
    },
  };
});

const { createTeammateSendTool } = await import("../tools/teammate-send-tool.js");
const { createTeammateTool } = await import("../tools/teammate-tool.js");
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");
const { API_TURN_TEAM_CHAT_TREE_REFUSAL } = await import("./api-turn-tree.js");
const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { checkAgentChatTargetAccess, resolveAgentChatToolContext } = await import("./target.js");
const { closeTeamChatThreadStore, listPendingTeamChatPosts, openTeamChatThread, setTeamChatDbPathForTests } =
  await import("./thread-store.js");

const CONTACT_AGENT = "public-intake";
const STRICT_AGENT = "strict-intake";
const CONTACT_DM = `agent:${CONTACT_AGENT}:telegram:bot:direct:77`;
const STRICT_DM = `agent:${STRICT_AGENT}:telegram:bot:direct:88`;
const OWN_CHILD = `agent:${CONTACT_AGENT}:subagent:own-child-1`;
const SAME_AGENT_UNRELATED = `agent:${CONTACT_AGENT}:subagent:unrelated-helper`;
const LEAD_SUBAGENT = "agent:main:subagent:a2a-lead-session";
const RELAY_TARGET = "agent:ops:subagent:a2a-contact-relay";
const OPS_UNRELATED = "agent:ops:subagent:a2a-other-worker";
const OPERATOR_MAIN = "agent:main:main";
const OPERATOR_DASHBOARD = "agent:main:dashboard:00000000-0000-4000-8000-000000000003";
const WORKER_UNDER_SUBAGENT = "agent:worker:subagent:a2a-child-of-relay";
const WORKER_UNDER_MAIN = "agent:worker:subagent:a2a-child-of-main";
const WORKER_DETACHED = "agent:worker:subagent:a2a-detached";

const rows = new Map<string, SessionEntry>();
const labels = new Map<string, string>();
const deliverMock = vi.fn(async (_params: DeliverSessionInputParams) => ({
  deliveryId: "delivery-relay-fence",
  status: "queued" as const,
}));

function baseConfig(overrides?: {
  defaultsTargets?: string[];
  contactTargets?: string[];
  strictTargets?: string[];
}): PlayerOneConfig {
  return {
    agents: {
      ...(overrides?.defaultsTargets !== undefined
        ? { defaults: { outsideRelayTargets: overrides.defaultsTargets } }
        : {}),
      list: [
        { id: "main" },
        { id: "ops" },
        { id: "worker" },
        {
          id: CONTACT_AGENT,
          ...(overrides?.contactTargets !== undefined ? { outsideRelayTargets: overrides.contactTargets } : {}),
        },
        {
          id: STRICT_AGENT,
          ...(overrides?.strictTargets !== undefined ? { outsideRelayTargets: overrides.strictTargets } : {}),
        },
      ],
    },
    tools: {
      sessions: { visibility: "all" },
      agentToAgent: { enabled: true },
    },
  } as PlayerOneConfig;
}

const loadSessionEntry = (key: string) => ({
  cfg: {},
  storePath: "",
  store: {},
  entry: rows.get(key),
  canonicalKey: key,
});

const callGateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
  if (request.method === "sessions.resolve") {
    const label = typeof request.params?.label === "string" ? request.params.label.trim() : "";
    const resolved = labels.get(label);
    if (!resolved) {
      throw new Error(`No session found with label: ${label}`);
    }
    return { ok: true, key: resolved };
  }
  if (request.method === "sessions.create" || request.method === "sessions.patch") {
    const key = typeof request.params?.key === "string" ? request.params.key : "";
    if (key && !rows.has(key)) {
      rows.set(key, { sessionId: `s-${rows.size + 1}`, updatedAt: 1 });
    }
    return { ok: true, key };
  }
  return { ok: true };
});

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1209-contact-relay-fence-"));
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));

  rows.clear();
  labels.clear();
  hoisted.warns.length = 0;
  rows.set(CONTACT_DM, { sessionId: "s-contact-dm", updatedAt: 1 });
  rows.set(STRICT_DM, { sessionId: "s-strict-dm", updatedAt: 1 });
  rows.set(OWN_CHILD, { sessionId: "s-own-child", updatedAt: 1, spawnedBy: CONTACT_DM });
  rows.set(SAME_AGENT_UNRELATED, { sessionId: "s-same-unrelated", updatedAt: 1, spawnedBy: OPERATOR_MAIN });
  rows.set(LEAD_SUBAGENT, { sessionId: "s-lead-subagent", updatedAt: 1, spawnedBy: OPERATOR_MAIN });
  rows.set(RELAY_TARGET, { sessionId: "s-relay-target", updatedAt: 1, spawnedBy: OPERATOR_MAIN });
  rows.set(OPS_UNRELATED, { sessionId: "s-ops-unrelated", updatedAt: 1, spawnedBy: OPERATOR_MAIN });
  rows.set(OPERATOR_MAIN, { sessionId: "s-main", updatedAt: 1, ownerAuthority: true });
  rows.set(OPERATOR_DASHBOARD, { sessionId: "s-dashboard", updatedAt: 1, ownerAuthority: true });
  rows.set(WORKER_UNDER_SUBAGENT, { sessionId: "s-under-sub", updatedAt: 1, spawnedBy: RELAY_TARGET });
  rows.set(WORKER_UNDER_MAIN, { sessionId: "s-under-main", updatedAt: 1, spawnedBy: OPERATOR_MAIN });
  rows.set(WORKER_DETACHED, {
    sessionId: "s-detached",
    updatedAt: 1,
    spawnedBy: RELAY_TARGET,
    reportsTo: "!top",
  });

  labels.set("team-chat-ops-manager-1", LEAD_SUBAGENT);
  labels.set("ops-contact-relay", RELAY_TARGET);
  labels.set("own-helper", OWN_CHILD);

  deliverMock.mockReset().mockResolvedValue({ deliveryId: "delivery-relay-fence", status: "queued" });
  callGateway.mockClear();
  const unused = async () => {
    throw new Error("unexpected");
  };
  setGatewaySessionInputRuntime({
    deliver: deliverMock,
    ensureTarget: unused,
    cancel: unused,
    deliveryStatus: unused,
  });
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  resetRunTurnOriginsForTest();
  rows.clear();
  labels.clear();
  hoisted.warns.length = 0;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function toolsFor(sessionKey: string, runId: string, cfg: PlayerOneConfig) {
  const opts = {
    agentSessionKey: sessionKey,
    runId,
    sandboxed: false,
    config: cfg,
    callGateway: callGateway as never,
    loadSessionEntry: loadSessionEntry as never,
  };
  return {
    teammate: createTeammateTool(opts),
    teammateSend: createTeammateSendTool(opts),
  };
}

describe("T-1209 contact relay fence on outside turns", () => {
  it("refuses unconfigured out-of-tree :subagent: targets by sessionKey (both cross-agent and same-agent)", async () => {
    holdRunTurnOrigin("run-outside-subagent", { origin: "direct", passedOn: false }, CONTACT_DM);
    const { teammate, teammateSend } = toolsFor(CONTACT_DM, "run-outside-subagent", baseConfig());

    for (const target of [LEAD_SUBAGENT, SAME_AGENT_UNRELATED, OPS_UNRELATED]) {
      const tRes = (await teammate.execute("t1", { action: "send", sessionKey: target, message: "probe" }))
        .details as Record<string, unknown>;
      expect(tRes.status, `teammate->${target}`).toBe("forbidden");

      const sRes = (await teammateSend.execute("s1", { sessionKey: target, message: "probe" })).details as Record<
        string,
        unknown
      >;
      expect(sRes.status, `teammate_send->${target}`).toBe("forbidden");
    }

    // Non-harness :acp: target (no take-over open) is also refused at the outside fence, even if listed in outsideRelayTargets.
    const nonHarnessAcp = "agent:ops:acp:00000000-0000-4000-8000-000000000099";
    rows.set(nonHarnessAcp, {
      sessionId: "s-non-harness-acp",
      updatedAt: 1,
      spawnedBy: OPERATOR_MAIN,
      acp: { agent: "ops" } as SessionEntry["acp"],
    });
    const acpTools = toolsFor(CONTACT_DM, "run-outside-subagent", baseConfig({ contactTargets: [nonHarnessAcp] }));
    const acpRes = (await acpTools.teammateSend.execute("a1", { sessionKey: nonHarnessAcp, message: "probe" }))
      .details as Record<string, unknown>;
    expect(acpRes.status).toBe("forbidden");
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it("refuses guessable labels without leaking sessionKey or distinguishing existing vs unknown labels", async () => {
    holdRunTurnOrigin("run-outside-label", { origin: "direct", passedOn: false }, CONTACT_DM);
    const { teammate, teammateSend } = toolsFor(CONTACT_DM, "run-outside-label", baseConfig());

    const existingViaTeammate = (
      await teammate.execute("l1", { action: "send", label: "team-chat-ops-manager-1", message: "probe" })
    ).details as Record<string, unknown>;
    const unknownViaTeammate = (
      await teammate.execute("l2", { action: "send", label: "nonexistent-label-xyz", message: "probe" })
    ).details as Record<string, unknown>;

    expect(existingViaTeammate.status).toBe("forbidden");
    expect(existingViaTeammate.sessionKey).toBeUndefined();
    expect(existingViaTeammate).toEqual(unknownViaTeammate);

    const existingViaSend = (await teammateSend.execute("l3", { label: "team-chat-ops-manager-1", message: "probe" }))
      .details as Record<string, unknown>;
    const unknownViaSend = (await teammateSend.execute("l4", { label: "nonexistent-label-xyz", message: "probe" }))
      .details as Record<string, unknown>;

    expect(existingViaSend.status).toBe("forbidden");
    expect(existingViaSend.sessionKey).toBeUndefined();
    expect(existingViaSend).toEqual(unknownViaSend);
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it("masks sandboxed visibility, unresolved reference, and empty-key label lookups to the same neutral refusal with no key leak", async () => {
    holdRunTurnOrigin("run-outside-label-masks", { origin: "direct", passedOn: false }, CONTACT_DM);
    const unresolvedUuid = "00000000-0000-4000-8000-000000000042";
    labels.set("label-empty-key", "");
    labels.set("label-unresolved-ref", unresolvedUuid);

    resolutionTesting.setDepsForTest({
      callGateway: (async (request: { method: string }) => {
        if (request.method === "sessions.list") {
          return { sessions: [] };
        }
        throw new Error(`No session found: ${unresolvedUuid}`);
      }) as never,
    });

    const sandboxedGateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "sessions.resolve") {
        const label = typeof request.params?.label === "string" ? request.params.label.trim() : "";
        if (!labels.has(label)) {
          throw new Error(`No session found with label: ${label}`);
        }
        return { ok: true, key: labels.get(label) };
      }
      return { ok: true };
    });

    const cfg = baseConfig();
    const sandboxedSend = createTeammateSendTool({
      agentSessionKey: CONTACT_DM,
      runId: "run-outside-label-masks",
      sandboxed: true,
      config: cfg,
      callGateway: sandboxedGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });

    const unknownRes = (await sandboxedSend.execute("m0", { label: "nonexistent-label-xyz", message: "probe" }))
      .details as Record<string, unknown>;
    expect(unknownRes.status).toBe("forbidden");
    expect(unknownRes.sessionKey).toBeUndefined();

    // K: sandboxed requester (restrictToSpawned=true) resolves a label to an existing out-of-tree session;
    // resolveVisibleSessionReference returns hidden with visibilitySessionKey & displayKey, which must be masked.
    const hiddenVisibleRes = (await sandboxedSend.execute("m1", { label: "team-chat-ops-manager-1", message: "probe" }))
      .details as Record<string, unknown>;
    expect(hiddenVisibleRes).toEqual(unknownRes);
    expect(hiddenVisibleRes.sessionKey).toBeUndefined();
    expect(JSON.stringify(hiddenVisibleRes)).not.toContain(LEAD_SUBAGENT);

    // J: label resolves to a UUID reference that resolveSessionReference refuses.
    const unresolvedRefRes = (await sandboxedSend.execute("m2", { label: "label-unresolved-ref", message: "probe" }))
      .details as Record<string, unknown>;
    expect(unresolvedRefRes).toEqual(unknownRes);
    expect(unresolvedRefRes.sessionKey).toBeUndefined();
    expect(JSON.stringify(unresolvedRefRes)).not.toContain(unresolvedUuid);

    // I: sessions.resolve succeeds with an empty key.
    const emptyKeyRes = (await sandboxedSend.execute("m3", { label: "label-empty-key", message: "probe" }))
      .details as Record<string, unknown>;
    expect(emptyKeyRes).toEqual(unknownRes);
    expect(emptyKeyRes.sessionKey).toBeUndefined();

    expect(deliverMock).not.toHaveBeenCalled();
  });

  it("refuses pair sends by agentId and pre-existing threads to unconfigured :subagent: targets", async () => {
    holdRunTurnOrigin("run-outside-pair", { origin: "direct", passedOn: false }, CONTACT_DM);
    const cfg = baseConfig();
    const runtime = createAgentChatRuntime({
      agentSessionKey: CONTACT_DM,
      runId: "run-outside-pair",
      sandboxed: false,
      config: cfg,
      callGateway: callGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });

    const pairRes = (await runtime({ action: "send", agentId: "main", message: "hello" })).details as Record<
      string,
      unknown
    >;
    expect(pairRes.status).toBe("forbidden");

    const openPairRes = (await runtime({ action: "open", agentId: "main" })).details as Record<string, unknown>;
    expect(openPairRes.status).toBe("forbidden");

    const existingThread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: CONTACT_AGENT,
      requesterSessionKey: CONTACT_DM,
      targetAgentId: "main",
      targetSessionKey: LEAD_SUBAGENT,
      createdBy: CONTACT_DM,
    }).thread;
    const threadRes = (await runtime({ action: "send", threadId: existingThread.threadId, message: "hello" }))
      .details as Record<string, unknown>;
    expect(threadRes.status).toBe("forbidden");
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it("allows configured outsideRelayTargets (per-agent and defaults), refuses others, and ignores non-subagent/wildcard entries", async () => {
    holdRunTurnOrigin("run-configured", { origin: "direct", passedOn: false }, CONTACT_DM);
    holdRunTurnOrigin("run-strict", { origin: "direct", passedOn: false }, STRICT_DM);

    const cfg = baseConfig({
      defaultsTargets: [RELAY_TARGET],
      contactTargets: [RELAY_TARGET.toUpperCase(), OPERATOR_MAIN, OPERATOR_DASHBOARD, "*", "agent:ops:subagent:*"],
      strictTargets: [],
    });

    const contact = toolsFor(CONTACT_DM, "run-configured", cfg);
    const allowedByKey = (
      await contact.teammateSend.execute("c1", { sessionKey: RELAY_TARGET, message: "contact inquiry" })
    ).details as Record<string, unknown>;
    expect(allowedByKey.status).toBe("accepted");

    const allowedByLabel = (
      await contact.teammate.execute("c2", { action: "send", label: "ops-contact-relay", message: "follow-up" })
    ).details as Record<string, unknown>;
    expect(allowedByLabel.status).toBe("accepted");

    // Second unconfigured :subagent: on the same target agent stays refused.
    const deniedOtherOps = (await contact.teammateSend.execute("c3", { sessionKey: OPS_UNRELATED, message: "pivot" }))
      .details as Record<string, unknown>;
    expect(deniedOtherOps.status).toBe("forbidden");

    // Non-subagent entries placed in outsideRelayTargets are ignored and stay refused.
    for (const bad of [OPERATOR_MAIN, OPERATOR_DASHBOARD]) {
      const deniedOp = (await contact.teammateSend.execute("c4", { sessionKey: bad, message: "escape" }))
        .details as Record<string, unknown>;
      expect(deniedOp.status, bad).toBe("forbidden");
    }

    // Per-agent empty array overrides agents.defaults.outsideRelayTargets.
    const strict = toolsFor(STRICT_DM, "run-strict", cfg);
    const deniedByOverride = (await strict.teammateSend.execute("c5", { sessionKey: RELAY_TARGET, message: "blocked" }))
      .details as Record<string, unknown>;
    expect(deniedByOverride.status).toBe("forbidden");
    expect(deliverMock).toHaveBeenCalledTimes(2);
  });

  it("allows replying to a derived :subagent: lead, never to an operator lead or detached lead", async () => {
    holdRunTurnOrigin("run-under-sub", { origin: "direct", passedOn: true }, WORKER_UNDER_SUBAGENT);
    holdRunTurnOrigin("run-under-main", { origin: "direct", passedOn: true }, WORKER_UNDER_MAIN);
    holdRunTurnOrigin("run-detached", { origin: "direct", passedOn: true }, WORKER_DETACHED);
    const cfg = baseConfig();

    const underSub = toolsFor(WORKER_UNDER_SUBAGENT, "run-under-sub", cfg);
    const replyToLead = (await underSub.teammateSend.execute("d1", { sessionKey: RELAY_TARGET, message: "done" }))
      .details as Record<string, unknown>;
    expect(replyToLead.status).toBe("accepted");

    // Still cannot reach an unrelated subagent.
    const toOther = (await underSub.teammateSend.execute("d2", { sessionKey: LEAD_SUBAGENT, message: "nope" }))
      .details as Record<string, unknown>;
    expect(toOther.status).toBe("forbidden");

    // Spawned by agent:main:main -> still refused from messaging agent:main:main.
    const underMain = toolsFor(WORKER_UNDER_MAIN, "run-under-main", cfg);
    const toMain = (await underMain.teammateSend.execute("d3", { sessionKey: OPERATOR_MAIN, message: "nope" }))
      .details as Record<string, unknown>;
    expect(toMain.status).toBe("forbidden");

    // Detached from its starter (reportsTo: "!top") -> cannot message old starter.
    const detached = toolsFor(WORKER_DETACHED, "run-detached", cfg);
    const toOldLead = (await detached.teammateSend.execute("d4", { sessionKey: RELAY_TARGET, message: "nope" }))
      .details as Record<string, unknown>;
    expect(toOldLead.status).toBe("forbidden");
  });

  it("keeps own session tree (by key or label) and action=start working on outside turns", async () => {
    holdRunTurnOrigin("run-own-tree", { origin: "direct", passedOn: false }, CONTACT_DM);
    const { teammate, teammateSend } = toolsFor(CONTACT_DM, "run-own-tree", baseConfig());

    const toOwnChild = (await teammateSend.execute("o1", { sessionKey: OWN_CHILD, message: "check" }))
      .details as Record<string, unknown>;
    expect(toOwnChild.status).toBe("accepted");

    const toOwnLabel = (await teammate.execute("o2", { action: "send", label: "own-helper", message: "check" }))
      .details as Record<string, unknown>;
    expect(toOwnLabel.status).toBe("accepted");

    const started = (
      await teammate.execute("o3", {
        action: "start",
        agentId: CONTACT_AGENT,
        title: "Helper session",
        message: "new helper",
      })
    ).details as Record<string, unknown>;
    expect(started.status, JSON.stringify(started)).toBe("accepted");
  });

  it("allows replying to the inside :subagent: that opened a thread to the contact's chat (round trip), and refuses any other :subagent: or operator chat", async () => {
    const cfg = baseConfig();
    holdRunTurnOrigin("run-inside-open", { origin: "operator", passedOn: false }, RELAY_TARGET);
    holdRunTurnOrigin("run-main-open", { origin: "operator", passedOn: false }, OPERATOR_MAIN);
    holdRunTurnOrigin("run-contact-reply", { origin: "direct", passedOn: false }, CONTACT_DM);

    // 1. Inside :subagent: helper opens a thread to the contact's chat on an operator turn.
    const insideRuntime = createAgentChatRuntime({
      agentSessionKey: RELAY_TARGET,
      runId: "run-inside-open",
      sandboxed: false,
      config: cfg,
      callGateway: callGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });
    const opened = (
      await insideRuntime({ action: "send", sessionKey: CONTACT_DM, message: "Support helper checking in." })
    ).details as Record<string, unknown>;
    expect(opened.status, JSON.stringify(opened)).toBe("accepted");
    const threadId = (opened.thread as { threadId?: string } | undefined)?.threadId ?? "";
    expect(threadId).toBeTruthy();

    // Operator chat (agent:main:main) also opens a thread to the contact's chat — still never replyable on an outside turn.
    const mainRuntime = createAgentChatRuntime({
      agentSessionKey: OPERATOR_MAIN,
      runId: "run-main-open",
      sandboxed: false,
      config: cfg,
      callGateway: callGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });
    const mainOpened = (await mainRuntime({ action: "send", sessionKey: CONTACT_DM, message: "Operator check-in." }))
      .details as Record<string, unknown>;
    expect(mainOpened.status).toBe("accepted");
    const mainThreadId = (mainOpened.thread as { threadId?: string } | undefined)?.threadId ?? "";
    expect(mainThreadId).toBeTruthy();
    deliverMock.mockClear();

    // 2. Contact replies on an outside turn without any outsideRelayTargets configured:
    //    both by threadId and by teammate_send(sessionKey) to the opener are accepted and delivered.
    const contactRuntime = createAgentChatRuntime({
      agentSessionKey: CONTACT_DM,
      runId: "run-contact-reply",
      sandboxed: false,
      config: cfg,
      callGateway: callGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });
    const replyByThread = (await contactRuntime({ action: "send", threadId, message: "Here is the order reference." }))
      .details as Record<string, unknown>;
    expect(replyByThread.status, JSON.stringify(replyByThread)).toBe("accepted");

    const { teammateSend } = toolsFor(CONTACT_DM, "run-contact-reply", cfg);
    const replyByKey = (await teammateSend.execute("r1", { sessionKey: RELAY_TARGET, message: "One more detail." }))
      .details as Record<string, unknown>;
    expect(replyByKey.status, JSON.stringify(replyByKey)).toBe("accepted");
    expect(deliverMock).toHaveBeenCalledTimes(2);

    // 3. Same contact reply sent to a DIFFERENT :subagent: (even one that opened a thread to a *different* contact) is refused.
    holdRunTurnOrigin("run-ops-other-contact", { origin: "operator", passedOn: false }, OPS_UNRELATED);
    const otherInsideRuntime = createAgentChatRuntime({
      agentSessionKey: OPS_UNRELATED,
      runId: "run-ops-other-contact",
      sandboxed: false,
      config: cfg,
      callGateway: callGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });
    const otherContactOpened = (
      await otherInsideRuntime({ action: "send", sessionKey: STRICT_DM, message: "Checking in on another contact." })
    ).details as Record<string, unknown>;
    expect(otherContactOpened.status).toBe("accepted");
    deliverMock.mockClear();

    const toOtherSubagent = (await teammateSend.execute("r2", { sessionKey: OPS_UNRELATED, message: "pivot" }))
      .details as Record<string, unknown>;
    expect(toOtherSubagent.status).toBe("forbidden");

    // 4. Replying to agent:main:main via its opened threadId is STILL refused (never an operator chat).
    const toMainByThread = (await contactRuntime({ action: "send", threadId: mainThreadId, message: "escape" }))
      .details as Record<string, unknown>;
    expect(toMainByThread.status).toBe("forbidden");
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it("refuses api turns from using thread-opener, outsideRelayTargets, or :subagent: lead bypasses", async () => {
    const apiSession = `agent:${CONTACT_AGENT}:software:1`;
    rows.set(apiSession, { sessionId: "s-api-session", updatedAt: 1, messageOrigin: "api" });
    rows.set(RELAY_TARGET, {
      sessionId: "s-relay-target",
      updatedAt: 1,
      spawnedBy: OPERATOR_MAIN,
      messageOrigin: "operator",
    });

    const cfg = baseConfig({ contactTargets: [RELAY_TARGET] });
    holdRunTurnOrigin("run-inside-to-api", { origin: "operator", passedOn: false }, RELAY_TARGET);
    holdRunTurnOrigin("run-api-reply", { origin: "api", passedOn: false }, apiSession);
    holdRunTurnOrigin("run-api-under-sub", { origin: "api", passedOn: true }, WORKER_UNDER_SUBAGENT);

    // Inside :subagent: opens a thread to the api session.
    const insideRuntime = createAgentChatRuntime({
      agentSessionKey: RELAY_TARGET,
      runId: "run-inside-to-api",
      sandboxed: false,
      config: cfg,
      callGateway: callGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });
    const opened = (await insideRuntime({ action: "send", sessionKey: apiSession, message: "Ping from inside." }))
      .details as Record<string, unknown>;
    expect(opened.status, JSON.stringify(opened)).toBe("accepted");
    const threadId = (opened.thread as { threadId?: string } | undefined)?.threadId ?? "";
    expect(threadId).toBeTruthy();
    deliverMock.mockClear();

    // API turn replying by threadId or sessionKey (despite opened thread + outsideRelayTargets) must be refused by #1153's api block.
    const apiRuntime = createAgentChatRuntime({
      agentSessionKey: apiSession,
      runId: "run-api-reply",
      sandboxed: false,
      config: cfg,
      callGateway: callGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });
    const replyByThread = (await apiRuntime({ action: "send", threadId, message: "API reply via thread" }))
      .details as Record<string, unknown>;
    expect(replyByThread).toMatchObject({ status: "forbidden", error: API_TURN_TEAM_CHAT_TREE_REFUSAL });

    const { teammateSend } = toolsFor(apiSession, "run-api-reply", cfg);
    const replyByKey = (await teammateSend.execute("api-1", { sessionKey: RELAY_TARGET, message: "API reply via key" }))
      .details as Record<string, unknown>;
    expect(replyByKey).toMatchObject({ status: "forbidden", error: API_TURN_TEAM_CHAT_TREE_REFUSAL });

    // API turn inside a worker whose :subagent: lead is operator-origin cannot reach its lead either.
    const underSubTools = toolsFor(WORKER_UNDER_SUBAGENT, "run-api-under-sub", cfg);
    const replyToLead = (
      await underSubTools.teammateSend.execute("api-2", { sessionKey: RELAY_TARGET, message: "API reply to lead" })
    ).details as Record<string, unknown>;
    expect(replyToLead).toMatchObject({ status: "forbidden", error: API_TURN_TEAM_CHAT_TREE_REFUSAL });

    expect(deliverMock).not.toHaveBeenCalled();
  });

  it("logs a warning with session, target, and 'no origin stamp, treated as outside' when refusing a missing-origin run", async () => {
    const cfg = baseConfig();

    // Run has a runId but no held origin (and row has no messageOrigin) -> fails closed as outside AND logs loudly.
    const { teammate, teammateSend } = toolsFor(LEAD_SUBAGENT, "run-missing-origin-stamp", cfg);
    const viaTeammate = (
      await teammate.execute("mo-1", { action: "send", sessionKey: OPS_UNRELATED, message: "cross-tree" })
    ).details as Record<string, unknown>;
    expect(viaTeammate.status).toBe("forbidden");

    const viaSend = (await teammateSend.execute("mo-2", { sessionKey: OPS_UNRELATED, message: "cross-tree" }))
      .details as Record<string, unknown>;
    expect(viaSend.status).toBe("forbidden");
    expect(deliverMock).not.toHaveBeenCalled();

    const missingOriginWarns = hoisted.warns.filter((line) => line.includes("no origin stamp, treated as outside"));
    expect(missingOriginWarns.length).toBeGreaterThanOrEqual(2);
    for (const line of missingOriginWarns) {
      expect(line).toContain(`session=${JSON.stringify(LEAD_SUBAGENT)}`);
      expect(line).toContain(`target=${JSON.stringify(OPS_UNRELATED)}`);
      expect(line).not.toContain("\n");
    }

    // Keys containing control characters / newlines are JSON-quoted so they cannot split log lines.
    hoisted.warns.length = 0;
    const newlineTarget = "agent:ops:subagent:a2a-line1\nforged-log-line";
    rows.set(newlineTarget, { sessionId: "s-newline-target", updatedAt: 1, spawnedBy: OPERATOR_MAIN });
    const missingCtx = resolveAgentChatToolContext({
      agentSessionKey: LEAD_SUBAGENT,
      runId: "run-missing-origin-newline",
      sandboxed: false,
      config: cfg,
      loadSessionEntry: loadSessionEntry as never,
    });
    const newlineAccess = await checkAgentChatTargetAccess({ context: missingCtx, targetSessionKey: newlineTarget });
    expect(newlineAccess.ok).toBe(false);
    const newlineWarns = hoisted.warns.filter((line) => line.includes("no origin stamp, treated as outside"));
    expect(newlineWarns).toHaveLength(1);
    expect(newlineWarns[0]).toContain(`target=${JSON.stringify(newlineTarget)}`);
    expect(newlineWarns[0]).not.toContain("\n");

    // Control: a normal outside turn that DOES carry an origin stamp (direct) does not emit the missing-origin warning.
    hoisted.warns.length = 0;
    holdRunTurnOrigin("run-stamped-outside", { origin: "direct", passedOn: false }, CONTACT_DM);
    const stamped = toolsFor(CONTACT_DM, "run-stamped-outside", cfg);
    const refused = (await stamped.teammateSend.execute("mo-3", { sessionKey: OPS_UNRELATED, message: "probe" }))
      .details as Record<string, unknown>;
    expect(refused.status).toBe("forbidden");
    expect(hoisted.warns.filter((line) => line.includes("no origin stamp, treated as outside"))).toHaveLength(0);
  });

  it("pins operator-turn team-chat deliveries (send and start) as carrying origin='operator' across cross-tree hops", async () => {
    const cfg = baseConfig();
    holdRunTurnOrigin("run-op-lead", { origin: "operator", passedOn: false }, LEAD_SUBAGENT);
    const leadTools = toolsFor(LEAD_SUBAGENT, "run-op-lead", cfg);

    // 1. Cross-tree teammate send from lead -> unconfigured worker carries origin="operator".
    const sent = (
      await leadTools.teammate.execute("op-1", {
        action: "send",
        sessionKey: OPS_UNRELATED,
        message: "Gate PR #1160",
      })
    ).details as Record<string, unknown>;
    expect(sent.status, JSON.stringify(sent)).toBe("accepted");

    // 2. Cross-tree teammate_send carries origin="operator".
    const sent2 = (await leadTools.teammateSend.execute("op-2", { sessionKey: RELAY_TARGET, message: "Status check" }))
      .details as Record<string, unknown>;
    expect(sent2.status, JSON.stringify(sent2)).toBe("accepted");

    // 3. teammate(action="start") from operator turn delivers with origin="operator".
    const started = (
      await leadTools.teammate.execute("op-3", {
        action: "start",
        agentId: "ops",
        title: "Ops helper",
        message: "Run audit",
      })
    ).details as Record<string, unknown>;
    expect(started.status, JSON.stringify(started)).toBe("accepted");

    expect(deliverMock).toHaveBeenCalledTimes(3);
    for (const [call] of deliverMock.mock.calls) {
      expect(call.input.kind).toBe("user");
      if (call.input.kind === "user") {
        expect(call.input.inputProvenance?.origin).toBe("operator");
      }
    }

    // 4. The delivered origin on hop 1 keeps the worker's next cross-tree hop inside (not treated as outside).
    const firstDelivery = deliverMock.mock.calls[0]?.[0];
    const deliveredOrigin =
      firstDelivery?.input.kind === "user" ? firstDelivery.input.inputProvenance?.origin : undefined;
    expect(deliveredOrigin).toBe("operator");
    const workerTurnOrigin = { origin: deliveredOrigin, passedOn: true } as const;
    expect(isOutsideTurnForGate({ turnOrigin: workerTurnOrigin })).toBe(false);

    holdRunTurnOrigin("run-op-worker-hop", workerTurnOrigin, OPS_UNRELATED);
    const workerTools = toolsFor(OPS_UNRELATED, "run-op-worker-hop", cfg);
    const hop2 = (await workerTools.teammateSend.execute("op-4", { sessionKey: RELAY_TARGET, message: "Handover" }))
      .details as Record<string, unknown>;
    expect(hop2.status, JSON.stringify(hop2)).toBe("accepted");
    const hop2Delivery = deliverMock.mock.calls[3]?.[0];
    expect(hop2Delivery?.input.kind === "user" ? hop2Delivery.input.inputProvenance?.origin : undefined).toBe(
      "operator",
    );

    // 5. Sender-side outgoing descriptor on immediate send (runtime.ts) also carries origin="operator".
    const sentMessages = sent.teamChatMessages as Array<{ provenance?: { origin?: string } }> | undefined;
    expect(sentMessages?.[0]?.provenance?.origin).toBe("operator");

    // 6. Busy-target / queued path (action="post" -> queueTeamChatPost, runtime-thread.ts): persisted post
    //    and sender-side descriptor both carry origin="operator" (red if queued-path stamp is dropped).
    const leadRuntime = createAgentChatRuntime({
      agentSessionKey: LEAD_SUBAGENT,
      runId: "run-op-lead",
      sandboxed: false,
      config: cfg,
      callGateway: callGateway as never,
      loadSessionEntry: loadSessionEntry as never,
    });
    const posted = (
      await leadRuntime({
        action: "post",
        sessionKey: OPS_UNRELATED,
        message: "Queued update for busy worker",
      })
    ).details as Record<string, unknown>;
    expect(posted.status, JSON.stringify(posted)).toBe("posted");
    const pendingPosts = listPendingTeamChatPosts(OPS_UNRELATED);
    expect(pendingPosts).toHaveLength(1);
    expect(pendingPosts[0]?.descriptor.provenance?.origin).toBe("operator");

    const postedMessages = posted.teamChatMessages as Array<{ provenance?: { origin?: string } }> | undefined;
    expect(postedMessages?.[0]?.provenance?.origin).toBe("operator");
  });
});
