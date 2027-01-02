import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { readHarnessSessionStart } from "../../acp/control-plane/manager.hand-over.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveHarnessCaller } from "../../gateway/harness-pool/caller.js";
import { writeHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import { openHarnessPool } from "../../gateway/harness-pool/pool.js";
import { readHarnessSessionStanding } from "../../mcp-server/harness-session/standing.js";
import type { McpSessionActor } from "../../mcp-server/session-actor.js";
import { buildSessionAgentTools, type SessionAgentToolDeps } from "../../mcp-server/tools/session-agent-tools.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId, updateProject } from "../../projects/store.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import type { SpawnAcpParams, SpawnAcpResult } from "../acp-spawn.js";
import { recordChosenAgentProfile } from "../agent-profiles/store.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { HarnessChatModels } from "../harness-chat-model/chat-models.js";
import {
  harnessSessionKeyAuthority,
  harnessToolDoorLimits,
  isAuthorizedAcpSession,
} from "../harness-permissions/index.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { type StartHarnessDeps, startHarnessTeammate } from "../team-chat/start-harness.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { __resetGatewayUnfencedWarningsForTest } from "./gateway-unfenced-warning.js";
import { type OpenHarnessChatDeps, openHarnessAgentChat } from "./open-chat.js";
import { eligibleHarnessesForEntry, resolveSessionStartTarget } from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;
const MANDATORY_WARNING_LINE = "Arc's delete and protected-path checks don't apply here.";

let stateDir = "";
let cfg: PlayerOneConfig = {};

function writeTestConfig(config: PlayerOneConfig): void {
  cfg = config;
  const configPath = path.join(stateDir, "1p.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
}

function makeStore(profiles: AuthProfileStore["profiles"]): AuthProfileStore {
  return {
    version: 1,
    profiles,
    usageStats: {},
    accountPlace: Object.fromEntries(Object.keys(profiles).map((id) => [id, "routable" as const])),
  };
}

function makeChatModels(harness: string, models: string[]): NonNullable<OpenHarnessChatDeps["models"]> {
  return async (): Promise<HarnessChatModels> => ({
    agentId: "planner",
    harness,
    models,
    source: "arc",
  });
}

beforeEach(() => {
  closeRoutingStore();
  closePlayerOneDb();
  __resetGatewayUnfencedWarningsForTest();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-ordinary-harness-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  flushRouterCaches();
  const plannerWs = path.join(stateDir, "workspaces", "planner");
  fs.mkdirSync(plannerWs, { recursive: true });
  fs.writeFileSync(path.join(plannerWs, "AGENTS.md"), "# Planner rules\nKeep edits small.\n");
  fs.writeFileSync(path.join(plannerWs, "ROLE.md"), "You coordinate implementation.\n");
  writeTestConfig({
    acp: { enabled: true },
    agents: {
      list: [
        {
          id: "planner",
          workspace: plannerWs,
          tools: { profile: "coding" },
        },
        {
          id: "jailbot",
          sandbox: { mode: "all" },
          tools: { profile: "coding" },
        },
        {
          id: "publicbot",
          tools: { profile: "coding" },
        },
        {
          id: "noshell",
          tools: { profile: "coding", deny: ["exec"] },
        },
        {
          id: "supportbot",
          tools: { allow: ["read", "todo"] },
        },
      ],
    },
  });
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  __resetGatewayUnfencedWarningsForTest();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  if (PREV_STATE_DIR === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = PREV_STATE_DIR;
  }
  if (PREV_CONFIG_PATH === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = PREV_CONFIG_PATH;
  }
  if (stateDir) {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

describe("Commit 5: ordinary agents on Claude Code or Codex on the gateway", () => {
  it("keeps Auto unchanged, allows trusted shell-capable ordinary agents on claude/codex, and refuses sandboxed, public, no-shell, and unsupported harnesses", async () => {
    await recordChosenAgentProfile({ agentId: "publicbot", profile: "public" });

    const store = makeStore({
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3600_000 },
      "openai:sub": { type: "oauth", provider: "openai", access: "tok", expires: Date.now() + 3600_000 },
    });
    saveAuthProfileStore(store);

    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub", "openai:sub"],
      allowedHarnesses: ["arc", "claude", "codex"],
    });
    writeAccountPool({
      id: "claude-only-other",
      name: "Other Claude Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["claude"],
    });
    // Set harnessPool:claude to an unrelated pool to prove ordinary agents do NOT inherit harness Rule 5!
    writeHarnessPoolRecord("claude", { accounts: [], poolId: "claude-only-other" });

    // Auto (no explicit harness): unchanged -> kind "none".
    const autoDecision = await resolveSessionStartTarget(
      {
        agentId: "planner",
        cfg,
        routingEntries: ["anthropic/claude-opus-4-6"],
        store,
      },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(autoDecision).toEqual({ kind: "none" });

    // Trusted ordinary agent with [harness=claude] settles to Default Pool (not harnessPool:claude) and succeeds.
    const claudeDecision = await resolveSessionStartTarget(
      {
        agentId: "planner",
        cfg,
        routingEntries: ["anthropic/claude-opus-4-6[harness=claude]"],
        store,
      },
      { familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []) },
    );
    expect(claudeDecision.kind).toBe("target");
    if (claudeDecision.kind === "target") {
      expect(claudeDecision.target.harness).toBe("claude");
      expect(claudeDecision.target.ordinaryAgent).toBe(true);
      expect(claudeDecision.target.gatewayUnfenced).toBe(true);
      expect(claudeDecision.target.machine).toBeNull();
      expect(claudeDecision.target.settledPool?.poolId).toBe("default");
    }

    // Refusals: sandboxed, public, no-shell, support allowlist, antigravity (commit 6), kimi (unsupported).
    const sandboxed = await resolveSessionStartTarget(
      { agentId: "jailbot", cfg, requestedHarness: "claude", store },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(sandboxed).toMatchObject({ kind: "refused", code: "ordinary_agent_sandboxed" });

    const pub = await resolveSessionStartTarget(
      { agentId: "publicbot", cfg, requestedHarness: "claude", store },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(pub).toMatchObject({ kind: "refused", code: "ordinary_agent_public" });

    const noShell = await resolveSessionStartTarget(
      { agentId: "noshell", cfg, requestedHarness: "claude", store },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(noShell).toMatchObject({ kind: "refused", code: "ordinary_agent_no_gateway_shell" });

    const support = await resolveSessionStartTarget(
      { agentId: "supportbot", cfg, requestedHarness: "codex", store },
      { familyHarnessesOf: () => ["codex"] },
    );
    expect(support).toMatchObject({ kind: "refused", code: "ordinary_agent_no_gateway_shell" });

    const agy = await resolveSessionStartTarget(
      { agentId: "planner", cfg, requestedHarness: "antigravity", store },
      { familyHarnessesOf: () => [] },
    );
    expect(agy).toMatchObject({ kind: "refused", code: "pool_harness_not_allowed" });

    const kimi = await resolveSessionStartTarget(
      { agentId: "planner", cfg, requestedHarness: "kimi", store },
      { familyHarnessesOf: () => [] },
    );
    expect(kimi).toMatchObject({ kind: "refused", code: "ordinary_agent_harness_unsupported" });

    // eligibleHarnessesForEntry matches the exact same rules.
    const eligible = eligibleHarnessesForEntry(
      { cfg, agentId: "planner", entry: "anthropic/claude-opus-4-6", store },
      { familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []) },
    );
    expect(eligible.pool?.id).toBe("default");
    expect(eligible.harnesses.find((h) => h.harness === "claude")?.eligible).toBe(true);
    expect(eligible.harnesses.find((h) => h.harness === "arc")?.eligible).toBe(true);
    expect(eligible.harnesses.find((h) => h.harness === "antigravity")).toMatchObject({
      eligible: false,
      code: "pool_harness_not_allowed",
    });

    const eligibleNoShell = eligibleHarnessesForEntry(
      { cfg, agentId: "noshell", store },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(eligibleNoShell.harnesses.find((h) => h.harness === "claude")).toMatchObject({
      eligible: false,
      code: "ordinary_agent_no_gateway_shell",
    });
  });

  it("authorizes ordinary trusted agent harness sessions via runtime-recorded sessionTarget (ordinary key and ACP key) and keeps sandboxed, public, unregistered, and unreadable fail-closed", async () => {
    await recordChosenAgentProfile({ agentId: "publicbot", profile: "public" });
    const acpKey = "agent:planner:acp:11111111-1111-4111-8111-111111111111";
    const ordinaryKey = "agent:planner:chat:22222222-2222-4222-8222-222222222222";
    const acpTarget = createSessionTarget({
      sessionKey: acpKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    const ordinaryTarget = createSessionTarget({
      sessionKey: ordinaryKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(acpTarget.ok && ordinaryTarget.ok).toBe(true);
    if (!acpTarget.ok || !ordinaryTarget.ok) {
      return;
    }
    const baseEntry = (sessionTarget?: SessionEntry["sessionTarget"]): SessionEntry => ({
      sessionId: "s-1",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "run-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      ...(sessionTarget ? { sessionTarget } : {}),
    });

    // Without recorded sessionTarget, ordinary agent ACP key stays refused.
    expect(isAuthorizedAcpSession(acpKey, baseEntry(), cfg)).toBe(false);
    // With recorded sessionTarget, both ACP key and ordinary-form key are authorized!
    expect(isAuthorizedAcpSession(acpKey, baseEntry(acpTarget.target), cfg)).toBe(true);
    expect(
      harnessSessionKeyAuthority({
        sessionKey: ordinaryKey,
        entry: baseEntry(ordinaryTarget.target),
        agentId: "planner",
        cfg,
      }),
    ).toBe("allowed");

    // Standing stands for ordinary trusted agent with recorded sessionTarget.
    const stand = readHarnessSessionStanding(
      { credentialId: "hs-1", sessionKey: ordinaryKey, agentId: "planner", agent: "claude" },
      { readEntry: () => baseEntry(ordinaryTarget.target), loadConfig: () => cfg },
    );
    expect(stand.ok).toBe(true);

    // Sandboxed, public, and no-shell ordinary agents remain REFUSED even with a valid sessionTarget.
    const noShellAcpKey = "agent:noshell:acp:33333333-3333-4333-8333-333333333331";
    const noShellOrdKey = "agent:noshell:chat:33333333-3333-4333-8333-333333333332";
    const noShellAcpTarget = createSessionTarget({
      sessionKey: noShellAcpKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    const noShellOrdTarget = createSessionTarget({
      sessionKey: noShellOrdKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(noShellAcpTarget.ok && noShellOrdTarget.ok).toBe(true);
    if (noShellAcpTarget.ok && noShellOrdTarget.ok) {
      expect(isAuthorizedAcpSession(noShellAcpKey, baseEntry(noShellAcpTarget.target), cfg)).toBe(false);
      expect(
        harnessSessionKeyAuthority({
          sessionKey: noShellOrdKey,
          entry: baseEntry(noShellOrdTarget.target),
          agentId: "noshell",
          cfg,
        }),
      ).toBe("refused");
    }

    const jailKey = "agent:jailbot:chat:33333333-3333-4333-8333-333333333333";
    const jailTarget = createSessionTarget({
      sessionKey: jailKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(jailTarget.ok).toBe(true);
    if (jailTarget.ok) {
      expect(
        harnessSessionKeyAuthority({
          sessionKey: jailKey,
          entry: baseEntry(jailTarget.target),
          agentId: "jailbot",
          cfg,
        }),
      ).toBe("refused");
    }

    const pubKey = "agent:publicbot:chat:44444444-4444-4444-8444-444444444444";
    const pubTarget = createSessionTarget({
      sessionKey: pubKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(pubTarget.ok).toBe(true);
    if (pubTarget.ok) {
      expect(
        harnessSessionKeyAuthority({
          sessionKey: pubKey,
          entry: baseEntry(pubTarget.target),
          agentId: "publicbot",
          cfg,
        }),
      ).toBe("refused");
    }

    // Unreadable agent_harness table still fails closed.
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(isAuthorizedAcpSession(acpKey, baseEntry(acpTarget.target), cfg)).toBe(false);
    expect(
      harnessSessionKeyAuthority({
        sessionKey: ordinaryKey,
        entry: baseEntry(ordinaryTarget.target),
        agentId: "planner",
        cfg,
      }),
    ).toBe("refused");
  });

  it("preserves session-start and owner rights for ordinary trusted agent harness chats while keeping harness agents clamped", () => {
    const harnessLimits = harnessToolDoorLimits(["journal"]);
    expect(harnessLimits.deny).toContain("sessions_spawn");
    expect(harnessLimits.senderIsOwner).toBe(false);

    const ordinaryOwnerLimits = harnessToolDoorLimits(["journal"], {
      ordinaryTrustedAgent: true,
      senderIsOwner: true,
    });
    expect(ordinaryOwnerLimits.deny).not.toContain("sessions_spawn");
    expect(ordinaryOwnerLimits.deny).toContain("exec");
    expect(ordinaryOwnerLimits.deny).toContain("read");
    expect(ordinaryOwnerLimits.senderIsOwner).toBe(true);

    const ordinaryNonOwnerLimits = harnessToolDoorLimits(["journal"], {
      ordinaryTrustedAgent: true,
      senderIsOwner: false,
    });
    expect(ordinaryNonOwnerLimits.deny).not.toContain("sessions_spawn");
    expect(ordinaryNonOwnerLimits.senderIsOwner).toBe(false);

    // End-to-end buildSessionAgentTools check: ownerAuthority=true + inside turn passes senderIsOwner=true
    // without denying sessions_spawn; outside turn drops senderIsOwner=false; missing sessionTarget is refused.
    const ordinaryKey = "agent:planner:chat:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const ordinaryTarget = createSessionTarget({
      sessionKey: ordinaryKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(ordinaryTarget.ok).toBe(true);
    if (!ordinaryTarget.ok) {
      return;
    }
    const ownerEntry: SessionEntry = {
      sessionId: "s-own",
      updatedAt: 1,
      ownerAuthority: true,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "run-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: ordinaryTarget.target,
    };
    const capturedDoors: Array<{ deny?: readonly string[]; senderIsOwner?: boolean }> = [];
    const runDoor = (
      entryForSession: SessionEntry | undefined,
      turnOrigin: { origin?: "operator" | "contact"; passedOn: boolean },
    ) => {
      const actor: McpSessionActor = {
        sessionKey: ordinaryKey,
        agentId: "planner",
        speakerKey: ordinaryKey,
        logId: "log-1",
        turn: () => ({ runId: "r-1", origin: turnOrigin }),
        requireStanding: () => "planner",
      };
      const doorDeps: SessionAgentToolDeps = {
        loadConfig: () => cfg,
        openDoor: (input) => {
          capturedDoors.push({ deny: input.deny, senderIsOwner: input.turn?.senderIsOwner });
          return { ok: true, agentId: "planner", tools: [] };
        },
        invoke: async () => ({ ok: true, result: {} }),
        sandboxed: () => false,
        chainOf: () => undefined,
        halted: () => false,
        vaultTool: () => null,
        readSessionEntry: () => entryForSession,
      };
      return buildSessionAgentTools(actor, new Set(["journal"]), doorDeps);
    };

    runDoor(ownerEntry, { origin: "operator", passedOn: false });
    expect(capturedDoors.at(-1)?.senderIsOwner).toBe(true);
    expect(capturedDoors.at(-1)?.deny).not.toContain("sessions_spawn");

    // Outside turn drops senderIsOwner to false even when session has ownerAuthority=true.
    runDoor(ownerEntry, { origin: "contact", passedOn: false });
    expect(capturedDoors.at(-1)?.senderIsOwner).toBe(false);

    // Missing sessionTarget refuses the tool door completely.
    const countBefore = capturedDoors.length;
    runDoor({ ...ownerEntry, sessionTarget: undefined }, { origin: "operator", passedOn: false });
    expect(capturedDoors.length).toBe(countBefore);
  });

  it("opens an ordinary-form chat onto claude with one-time gateway warning, stamps ownerAuthority, keeps existing native chats native, and allows lead role in teammate start", async () => {
    const store = makeStore({
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3600_000 },
    });
    saveAuthProfileStore(store);
    const project = createProject({ name: "Run On Proj" });
    writeAccountPool({
      id: "proj-pool",
      name: "Project Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["arc", "claude"],
    });
    updateProject(project.id, { defaultPoolId: "proj-pool", allowedPools: ["proj-pool"] });
    writeRoutingTable({
      rules: [
        {
          id: "rule-proj-claude",
          when: [{ provider: "project", value: project.id }],
          use: { models: ["anthropic/claude-opus-4-6[harness=claude]"] },
        },
      ],
    });

    const chat1 = "agent:planner:chat:55555555-5555-4555-8555-555555555555";
    const chat2 = "agent:planner:chat:66666666-6666-4666-8666-666666666666";
    setSessionProjectId(chat1, project.id);
    setSessionProjectId(chat2, project.id);

    const initialized: Array<{ sessionKey: string; agent: string; cwd?: string }> = [];
    const firstStart = vi.fn();
    const stampedOwner: string[] = [];
    const open1 = await openHarnessAgentChat(
      { cfg, sessionKey: chat1, readEntry: () => undefined, byPerson: true },
      {
        initialize: async (p) => {
          firstStart(p);
          initialized.push({ sessionKey: p.sessionKey, agent: p.agent, cwd: p.cwd });
        },
        models: makeChatModels("claude", ["anthropic/claude-opus-4-6"]),
        stampOperatorOrigin: async (p) => {
          stampedOwner.push(p.sessionKey);
        },
        appendNotice: async () => ({ ok: true }),
        store,
      },
    );
    expect(open1.kind).toBe("opened");
    if (open1.kind === "opened") {
      expect(open1.warning).toContain(MANDATORY_WARNING_LINE);
    }
    expect(initialized).toHaveLength(1);
    expect(initialized[0]).toMatchObject({ sessionKey: chat1, agent: "claude" });
    // The rule chose the model, not the person who opened the chat.
    expect(firstStart).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "anthropic/claude-opus-4-6",
        pinModel: true,
        modelInitiatedBy: "rule",
        modelRule: { ruleId: "rule-proj-claude", when: [{ provider: "project", value: project.id }] },
      }),
    );
    expect(stampedOwner).toEqual([chat1]);

    // Second start for same (agent, harness) does not repeat the one-time warning.
    const open2 = await openHarnessAgentChat(
      { cfg, sessionKey: chat2, readEntry: () => undefined, byPerson: true },
      {
        initialize: async (p) => {
          initialized.push({ sessionKey: p.sessionKey, agent: p.agent, cwd: p.cwd });
        },
        models: makeChatModels("claude", ["anthropic/claude-opus-4-6"]),
        stampOperatorOrigin: async () => {},
        store,
      },
    );
    expect(open2.kind).toBe("opened");
    if (open2.kind === "opened") {
      expect(open2.warning).toBeUndefined();
    }

    // Non-person first message (e.g. hook or queued internal send) into a fresh ordinary-agent chat under a
    // [harness=claude] rule falls back to native Arc execution (kind: "none") rather than refusing.
    const nonPersonFresh = await openHarnessAgentChat(
      {
        cfg,
        sessionKey: "agent:planner:chat:77777777-7777-4777-8777-777777777778",
        readEntry: () => undefined,
        byPerson: false,
      },
      {
        initialize: async () => {
          throw new Error("must not initialize harness on non-person message");
        },
        store,
      },
    );
    expect(nonPersonFresh).toEqual({ kind: "none" });

    // Existing native chat (already has sessionId and no acp) is NOT switched mid-chat!
    const existingNative = await openHarnessAgentChat(
      {
        cfg,
        sessionKey: "agent:planner:chat:77777777-7777-4777-8777-777777777777",
        readEntry: () => ({ sessionId: "native-1", updatedAt: 1 }),
        byPerson: true,
      },
      {
        initialize: async () => {
          throw new Error("must not initialize existing native chat");
        },
        store,
      },
    );
    expect(existingNative).toEqual({ kind: "none" });

    // Existing harness agent set to folder reach on gateway also receives the one-time warning.
    await setAgentHarness({ ...defaultAgentHarnessRow("wren", "claude"), reach: "folder" });
    const wrenChat = "agent:wren:acp:88888888-8888-4888-8888-888888888888";
    setSessionProjectId(wrenChat, project.id);
    const openWren = await openHarnessAgentChat(
      { cfg, sessionKey: wrenChat, readEntry: () => undefined, byPerson: true },
      {
        appendNotice: async () => ({ ok: true }),
        initialize: async () => {},
        models: makeChatModels("claude", ["anthropic/claude-opus-4-6"]),
        stampOperatorOrigin: async () => {},
        store,
      },
    );
    expect(openWren.kind).toBe("opened");
    if (openWren.kind === "opened") {
      expect(openWren.warning).toContain(MANDATORY_WARNING_LINE);
    }

    // startHarnessTeammate allows ordinary trusted agent to start with role="manager" (no "cannot lead" refusal)!
    const spawnedCalls: SpawnAcpParams[] = [];
    const leadStartDeps: StartHarnessDeps = {
      spawn: async (p): Promise<SpawnAcpResult> => {
        spawnedCalls.push(p);
        return { status: "accepted", childSessionKey: "agent:planner:acp:99999999-9999-4999-8999-999999999999" };
      },
      drives: async () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_a, _o, fn) => ({ result: await fn() }),
      arcTeams: { read: () => ({ arcTeam: "div-1", role: "manager" }), write: async () => true },
      startProject: {
        resolveProject: () => project.id,
        projectName: () => "Run On Proj",
        memberAgents: () => new Set(["main", "planner"]),
        sessionProject: () => "default",
      },
      models: makeChatModels("claude", ["anthropic/claude-opus-4-6"]),
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      store,
    };
    const startedLead = await startHarnessTeammate(
      {
        agentId: "planner",
        title: "Lead work",
        message: "Coordinate release",
        role: "manager",
        project: project.id,
      },
      {
        agentSessionKey: "agent:main:main",
        config: cfg,
        operatorDeviceTurn: { sessionKey: "agent:main:main", origin: { origin: "operator", passedOn: false } },
      },
      leadStartDeps,
    );
    expect(startedLead).toMatchObject({ status: "accepted", harness: "claude", role: "manager" });
    expect(spawnedCalls).toHaveLength(1);
  });

  it("builds a full hand-over for an ordinary trusted agent on a harness, carrying workspace instructions, skills notice, and gateway unfenced warning", async () => {
    const key = "agent:planner:chat:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const target = createSessionTarget({
      sessionKey: key,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(target.ok).toBe(true);
    if (!target.ok) {
      return;
    }
    const entry: SessionEntry = {
      sessionId: "s-handover",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "run-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: target.target,
    };
    const start = await readHarnessSessionStart({
      cfg,
      sessionKey: key,
      cwd: undefined,
      entry,
      harness: "claude",
    });
    expect(start.handOver).toBeDefined();
    expect(start.handOver?.text).toContain("Keep edits small.");
    expect(start.handOver?.text).toContain("You coordinate implementation.");
    expect(start.handOver?.text).toContain(MANDATORY_WARNING_LINE);
    expect(start.handOver?.text).toContain("skills_load");
  });

  it("routes live openHarnessPool for an ordinary agent via its recorded sessionTarget to Default Pool without hijacking legacy no-row harness sessions", () => {
    const store = makeStore({
      "anthropic:default-sub": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-d",
        expires: Date.now() + 3600_000,
      },
      "anthropic:claude-sub": { type: "oauth", provider: "anthropic", access: "tok-c", expires: Date.now() + 3600_000 },
    });
    saveAuthProfileStore(store);

    // Default Pool has no allowedHarnesses set (must remain "all compatible"); harnessPool:claude points to studio.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:default-sub"],
    });
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:claude-sub"],
    });
    writeHarnessPoolRecord("claude", { accounts: [], poolId: "studio" });

    // 1) Ordinary agent with runtime-recorded harness sessionTarget -> resolves to Default Pool (NOT studio).
    const ordKey = "agent:planner:chat:dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const ordTarget = createSessionTarget({
      sessionKey: ordKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(ordTarget.ok).toBe(true);
    if (!ordTarget.ok) {
      return;
    }
    const ordSeat: SeatKeyRow = {
      keyId: "ak_ord_live",
      claimId: "claim-ord",
      resource: "harness:claude",
      sessionKey: ordKey,
      agentId: "planner",
      projectId: "",
      vaultItemId: "",
      createdAt: 1,
      expiresAt: Date.now() + 3_600_000,
    };
    const ordCaller = resolveHarnessCaller(ordSeat.keyId, {
      seatOf: () => ordSeat,
      entryOf: () => ({
        sessionId: "s-ord-live",
        updatedAt: 1,
        acp: {
          backend: "arc",
          agent: "claude",
          runtimeSessionName: "run-ord",
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
        sessionTarget: ordTarget.target,
      }),
      projectOf: () => undefined,
    });
    expect(ordCaller?.ordinaryAgentHarnessSession).toBe(true);
    const ordPool = openHarnessPool({
      apiKeyId: ordSeat.keyId,
      provider: "anthropic",
      cfg,
      store: () => store,
      caller: ordCaller,
      personsOwnChat: true,
    });
    expect(ordPool.walkOptions.poolId).toBe("default");
    expect(ordPool.walkOptions.listed).toEqual(["anthropic:default-sub"]);

    // When Default Pool restricts allowedHarnesses to exclude claude, the ordinary agent's live pool returns [].
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:default-sub"],
      allowedHarnesses: ["arc"],
    });
    const restrictedOrdPool = openHarnessPool({
      apiKeyId: ordSeat.keyId,
      provider: "anthropic",
      cfg,
      store: () => store,
      caller: ordCaller,
      personsOwnChat: true,
    });
    expect(restrictedOrdPool.walkOptions.listed).toEqual([]);

    // 2) Legacy / no-row ACP session without sessionTarget -> stays on harnessPool:claude ("studio"), never falls back to "arc".
    const legacyKey = "agent:legacy-coder:acp:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const legacySeat: SeatKeyRow = {
      keyId: "ak_legacy_live",
      claimId: "claim-legacy",
      resource: "harness:claude",
      sessionKey: legacyKey,
      agentId: "legacy-coder",
      projectId: "",
      vaultItemId: "",
      createdAt: 1,
      expiresAt: Date.now() + 3_600_000,
    };
    const legacyCaller = resolveHarnessCaller(legacySeat.keyId, {
      seatOf: () => legacySeat,
      entryOf: () => ({
        sessionId: "s-legacy-live",
        updatedAt: 1,
        acp: {
          backend: "arc",
          agent: "claude",
          runtimeSessionName: "run-legacy",
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
      }),
      projectOf: () => undefined,
    });
    expect(legacyCaller?.ordinaryAgentHarnessSession).toBeUndefined();
    const legacyPool = openHarnessPool({
      apiKeyId: legacySeat.keyId,
      provider: "anthropic",
      cfg,
      store: () => store,
      caller: legacyCaller,
      personsOwnChat: true,
    });
    expect(legacyPool.walkOptions.poolId).toBe("studio");
    expect(legacyPool.walkOptions.listed).toEqual(["anthropic:claude-sub"]);
  });

  it("refuses a fresh readHarnessSessionStart for an unauthorized ordinary agent while allowing harness-named gateway sessions", async () => {
    const cfg = {
      agents: {
        list: [{ id: "restricted", tools: { profile: "minimal" } }],
      },
    } satisfies PlayerOneConfig;
    await expect(
      readHarnessSessionStart({
        cfg,
        sessionKey: "agent:restricted:chat:ffffffff-ffff-4fff-8fff-ffffffffffff",
        cwd: undefined,
        harness: "claude",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
    });

    const seededSelf = await readHarnessSessionStart({
      cfg,
      sessionKey: "agent:codex:acp:11111111-2222-3333-4444-555555555555",
      cwd: undefined,
      harness: "codex",
    });
    expect(seededSelf).toEqual({ additionalDirectories: [], readOnly: false });
  });

  it("refuses ordinary-agent gateway folders containing NUL bytes or symlinks pointing outside the workspace", async () => {
    const plannerWs = path.join(stateDir, "workspaces", "planner");
    const outsideDir = path.join(stateDir, "outside-workspace");
    const insideSub = path.join(plannerWs, "sub");
    fs.mkdirSync(insideSub, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(plannerWs, "escape-link"));

    const store = makeStore({
      "anthropic:default-sub": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-d",
        expires: Date.now() + 3_600_000,
      },
    });
    saveAuthProfileStore(store);

    const familyDeps = { familyHarnessesOf: (p: string) => (p === "anthropic" ? ["claude"] : []) };
    const allowed = await resolveSessionStartTarget(
      {
        agentId: "planner",
        cfg,
        store,
        requestedHarness: "claude",
        folder: "sub",
      },
      familyDeps,
    );
    expect(allowed).toMatchObject({ kind: "target", target: { cwd: insideSub } });

    const nulResult = await resolveSessionStartTarget(
      {
        agentId: "planner",
        cfg,
        store,
        requestedHarness: "claude",
        folder: "sub\0dir",
      },
      familyDeps,
    );
    expect(nulResult).toMatchObject({ kind: "refused", code: "ordinary_agent_folder_outside_workspace" });

    const symlinkResult = await resolveSessionStartTarget(
      {
        agentId: "planner",
        cfg,
        store,
        requestedHarness: "claude",
        folder: "escape-link/nested",
      },
      familyDeps,
    );
    expect(symlinkResult).toMatchObject({ kind: "refused", code: "ordinary_agent_folder_outside_workspace" });
  });
});
