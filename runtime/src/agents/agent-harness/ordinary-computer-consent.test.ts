import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkHarnessSessionPoolAllowed } from "../../acp/control-plane/harness-endpoint.runtime.js";
import { readHarnessSessionStart } from "../../acp/control-plane/manager.hand-over.js";
import { AcpSessionManager, __testing as acpManagerTesting } from "../../acp/control-plane/manager.js";
import { DEFAULT_DEPS as DEFAULT_ACP_MANAGER_DEPS } from "../../acp/control-plane/manager.types.js";
import { encodeHarnessHandle } from "../../acp/harness-client/handle.js";
import type { AcpRuntime, AcpRuntimeEvent, AcpRuntimeHandle } from "../../acp/runtime/types.js";
import { HARNESSES } from "../../canon/harnesses/index.js";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { normalizePermissionRequestChange } from "../../canon/permission-requests.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { writeHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import {
  AGENT_TOOL_CLIENT_DISPLAY_NAME,
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../gateway/protocol/client-info.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import {
  approveDevicePairing,
  forgetStaleDevices,
  removePairedDevice,
  requestDevicePairing,
} from "../../infra/device-pairing.js";
import { removeMachine } from "../../machines/service.js";
import { changeMachine, readMachine } from "../../machines/store.js";
import { readHarnessSessionStanding } from "../../mcp-server/harness-session/standing.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../permission-requests/registry.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId, updateProject } from "../../projects/store.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { recordChosenAgentProfile } from "../agent-profiles/store.js";
import { removeAgentRecord } from "../agent-record/remove.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  checkHarnessComputer,
  harnessSessionKeyAuthority,
  isAuthorizedAcpSession,
} from "../harness-permissions/index.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { startHarnessTeammate, type StartHarnessDeps } from "../team-chat/start-harness.js";
import { createPermissionRequestTool } from "../tools/permission-request-tool.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { type OpenHarnessChatDeps, openHarnessAgentChat } from "./open-chat.js";
import {
  grantOrdinaryHarnessComputerConsent,
  hasOrdinaryHarnessComputerConsent,
  listOrdinaryHarnessComputerConsents,
  resolveOrdinaryHarnessComputerConsentPath,
  resolveOrdinaryHarnessComputerReach,
  revokeOrdinaryHarnessComputerConsent,
} from "./ordinary-computer-consent.js";
import { applyHarnessReachRequest, checkHarnessReachRequest } from "./reach-request.js";
import { registerHarnessAgentRpcs } from "./rpc.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "./store.js";
import { defaultHarnessUpdateDeps } from "./update-deps.js";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;

const NODE_A = "node-workstation-alpha-1111";
const NODE_B = "node-laptop-beta-2222";
const PROV = { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 } as const;
const MAIN_SESSION = "agent:main:main";
const OPERATOR_TURN = {
  sessionKey: MAIN_SESSION,
  agentId: "main",
  origin: { origin: "operator" as const, passedOn: false },
};
const OUTSIDE_TURN = {
  sessionKey: "agent:main:telegram:direct:555",
  agentId: "main",
  origin: { origin: "contact" as const, passedOn: false },
};

let stateDir = "";
let cfg: PlayerOneConfig = {};
let authStore: AuthProfileStore;
const delivered = vi.fn(async (_params: { input: { text?: string } }) => {});

function writeTestConfig(config: PlayerOneConfig): void {
  cfg = config;
  const configPath = path.join(stateDir, "1p.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
}

async function addSidekickMachine(name: string, nodeId: string): Promise<void> {
  await changeMachine(name, () => ({
    write: {
      kind: "sidekick",
      name,
      nodeId,
      setup: [],
      notes: "",
      provenance: PROV,
    },
    result: undefined,
  }));
}

function makeMachineStore(
  profiles: Array<{ profileId: string; nodeId: string; agentUse?: boolean }>,
): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(
      profiles.map((p) => [
        p.profileId,
        {
          type: "machine" as const,
          provider: "google-antigravity",
          nodeId: p.nodeId,
          status: "signed-in" as const,
          statusAt: 1,
        },
      ]),
    ),
    usageStats: {},
    agentUse: Object.fromEntries(
      profiles
        .filter((p) => p.agentUse !== undefined)
        .map((p) => [p.profileId, { allowed: p.agentUse as boolean, by: "operator", at: "2026-12-01T00:00:00.000Z" }]),
    ),
  };
}

function makeStartDeps(overrides: Partial<StartHarnessDeps> = {}): {
  deps: StartHarnessDeps;
  spawn: ReturnType<typeof vi.fn>;
} {
  const spawn = vi.fn(async () => ({
    status: "accepted" as const,
    childSessionKey: "agent:coder:acp:11111111-1111-4111-8111-111111111111",
    runId: "run-1",
  }));
  const deps: StartHarnessDeps = {
    spawn: spawn as unknown as StartHarnessDeps["spawn"],
    drives: () => true,
    mayStartHarness: async () => true,
    startOutsideRouting: async (_call, _opts, run) => ({ result: await run() }),
    arcTeams: {
      read: () => undefined,
      write: async () => true,
    },
    scheduled: {
      readJob: async () => undefined,
      makerIsOwnAgent: () => true,
      isSessionSandboxed: async () => false,
    },
    agentUse: {
      readFacts: async () => ({ kind: "untouched" }),
    },
    models: async ({ harness }) => ({
      agentId: "coder",
      harness: harness ?? "antigravity",
      models: ["antigravity/gemini-4-neon"],
      source: "harness",
      agentDefault: "antigravity/gemini-4-neon",
    }),
    store: authStore,
    ...overrides,
  };
  return { deps, spawn };
}

beforeEach(async () => {
  resetPermissionRequestsForTests();
  delivered.mockClear();
  closeRoutingStore();
  closePlayerOneDb();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-ord-consent-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  flushRouterCaches();

  const coderWs = path.join(stateDir, "workspaces", "coder");
  fs.mkdirSync(coderWs, { recursive: true });
  fs.writeFileSync(path.join(coderWs, "AGENTS.md"), "# Coder rules\n");

  writeTestConfig({
    acp: { enabled: true },
    agents: {
      list: [
        { id: "main", workspace: path.join(stateDir, "workspaces", "main"), tools: { profile: "coding" } },
        { id: "coder", workspace: coderWs, tools: { profile: "coding" } },
        { id: "jailbot", sandbox: { mode: "all" }, tools: { profile: "coding" } },
        { id: "publicbot", tools: { profile: "coding" } },
        { id: "noshell", tools: { profile: "coding", deny: ["exec"] } },
        { id: "harness-dev", workspace: path.join(stateDir, "workspaces", "harness-dev") },
      ],
    },
  });
  await recordChosenAgentProfile({ agentId: "publicbot", profile: "public" });
  await addSidekickMachine("dev-workstation", NODE_A);
  await addSidekickMachine("dev-laptop", NODE_B);

  const d1SignIn = machineSignInProfileId(NODE_A, "google-antigravity", "d1");
  const laptopSignIn = machineSignInProfileId(NODE_B, "google-antigravity");
  authStore = makeMachineStore([
    { profileId: d1SignIn, nodeId: NODE_A, agentUse: true },
    { profileId: laptopSignIn, nodeId: NODE_B, agentUse: true },
  ]);
  saveAuthProfileStore(authStore);

  writeAccountPool({
    id: "default",
    name: "Default Pool",
    isDefault: true,
    strategy: { kind: "inherit" },
    accountOrder: [],
    allowedHarnesses: ["arc", "claude", "antigravity"],
    harnessSignInRefs: [d1SignIn],
  });

  configurePermissionRequests({
    describeAgent: async (id) => {
      const names: Record<string, string> = {
        main: "Mai",
        coder: "Arc Coder",
        jailbot: "Jail Bot",
        publicbot: "Public Bot",
        noshell: "No Shell",
      };
      if (!names[id]) {
        return null;
      }
      return { id, name: names[id], sandboxed: id === "jailbot" };
    },
    checkChange: async (target, change) =>
      change.kind === "harness-reach"
        ? checkHarnessReachRequest(target.id, change, {
            getHarness: getAgentHarness,
            readMachine,
            config: () => cfg,
          })
        : null,
    apply: async (record) => {
      if (record.change.kind === "harness-reach") {
        await applyHarnessReachRequest(
          {
            agentId: record.targetId,
            change: record.change,
            ...(record.resolvedBy ? { resolvedBy: record.resolvedBy } : {}),
            requestId: record.id,
          },
          {
            ...defaultHarnessUpdateDeps(),
            config: () => cfg,
            readMachine,
            getHarness: getAgentHarness,
          },
        );
      }
    },
    appendPassive: async () => {},
    deliverTurn: delivered,
  });
});

afterEach(() => {
  resetPermissionRequestsForTests();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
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

describe("ordinary trusted agents on paired computers without a folder sandbox", () => {
  it("goes end-to-end from pool sign-in to checkHarnessComputer: asks once on a card naming agent/harness/computer, starts after yes, and never asks again on that computer", async () => {
    const { deps, spawn } = makeStartDeps();
    const startArgs = {
      agentId: "coder",
      runOn: "antigravity",
      title: "Fix bug",
      message: "Do the work",
    };
    const opts = {
      agentSessionKey: MAIN_SESSION,
      config: cfg,
      operatorDeviceTurn: OPERATOR_TURN,
    };

    // 1. Before approval: refused, nothing started, card raised naming agent, harness, and computer.
    const first = await startHarnessTeammate(startArgs, opts, deps);
    expect(first.status).toBe("error");
    expect(first.code).toBe("operator_approval_required");
    expect(first.error).toContain("Antigravity CLI");
    expect(first.error).toContain("dev-workstation");
    expect(first.error).toContain("without a sandbox");
    expect(first.error).not.toContain("on its page");
    expect(spawn).not.toHaveBeenCalled();

    const pending = listPermissionRequests({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.question).toContain("Arc Coder");
    expect(pending[0]?.question).toContain("Antigravity CLI");
    expect(pending[0]?.question).toContain("dev-workstation");
    expect(pending[0]?.question).toContain("without a sandbox");
    expect(pending[0]?.question).toContain("change anything on dev-workstation");

    // Retrying before approval deduplicates to the same card and still starts nothing.
    const retryBeforeYes = await startHarnessTeammate(startArgs, opts, deps);
    expect(retryBeforeYes.status).toBe("error");
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(1);
    expect(spawn).not.toHaveBeenCalled();

    // Direct checkHarnessComputer without consent refuses with an ordinary-agent message naming a real step.
    const sessionKey = "agent:coder:acp:11111111-1111-4111-8111-111111111111";
    const target = createSessionTarget({
      sessionKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-workstation", nodeId: NODE_A },
      signIn: { home: "d1" },
      recordedAt: 1,
    });
    expect(target.ok).toBe(true);
    if (!target.ok) {
      return;
    }
    const entry: SessionEntry = {
      sessionId: "s-1",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "antigravity",
        runtimeSessionName: "r-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: target.target,
    };
    // Without consent, readHarnessSessionStart fails closed AND direct checkHarnessComputer refuses with a real step.
    await expect(
      readHarnessSessionStart({
        cfg,
        sessionKey,
        cwd: undefined,
        entry,
        harness: "antigravity",
      }),
    ).rejects.toThrow(/no longer matches an authorized harness agent/u);
    const reachBeforeYes = resolveOrdinaryHarnessComputerReach({
      agentId: "coder",
      nodeId: NODE_A,
      harness: "antigravity",
    });
    expect(reachBeforeYes).toBe("folder");
    const checkBeforeYes = checkHarnessComputer({
      definition: HARNESSES.antigravity,
      computer: {
        name: "dev-workstation",
        nodeId: NODE_A,
        reach: reachBeforeYes,
        ordinaryAgent: true,
      },
      facts: { connected: true, platform: "linux", relay: true, displayName: "dev-workstation" },
      agentId: "coder",
    });
    expect(checkBeforeYes.ok).toBe(false);
    if (!checkBeforeYes.ok) {
      expect(checkBeforeYes.error).toContain("without a sandbox");
      expect(checkBeforeYes.error).toContain("Ask another agent in one of your chats");
      expect(checkBeforeYes.error).toContain("approve the access card there once");
      expect(checkBeforeYes.error).not.toContain("on its page");
    }

    // 2. Operator approves the card.
    const approved = await resolvePermissionRequest({
      id: pending[0].id,
      decision: "approve",
      resolvedBy: "operator",
      resolvedAsOperator: true,
    });
    expect(approved.ok).toBe(true);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(true);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_B })).toBe(false);

    // 3. Retry start: succeeds without a second card, and readHarnessSessionStart -> checkHarnessComputer passes!
    const second = await startHarnessTeammate(startArgs, opts, deps);
    expect(second.status).toBe("accepted");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(0);

    const startAfterYes = await readHarnessSessionStart({
      cfg,
      sessionKey,
      cwd: undefined,
      entry,
      harness: "antigravity",
    });
    expect(startAfterYes.computer).toEqual({
      name: "dev-workstation",
      nodeId: NODE_A,
      reach: "computer",
      home: "d1",
      ordinaryAgent: true,
    });
    const checkAfterYes = checkHarnessComputer({
      definition: HARNESSES.antigravity,
      computer: startAfterYes.computer!,
      facts: { connected: true, platform: "linux", relay: true, displayName: "dev-workstation" },
      agentId: "coder",
    });
    expect(checkAfterYes).toEqual({ ok: true, reach: "computer" });

    // 4. Subsequent start on the same computer does not ask again.
    const third = await startHarnessTeammate(startArgs, opts, deps);
    expect(third.status).toBe("accepted");
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(0);

    // 5. Starting on a DIFFERENT paired computer still refuses and asks again.
    const laptopSignIn = machineSignInProfileId(NODE_B, "google-antigravity");
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "claude", "antigravity"],
      harnessSignInRefs: [laptopSignIn],
    });
    const otherComputer = await startHarnessTeammate(startArgs, opts, deps);
    expect(otherComputer.status).toBe("error");
    expect(otherComputer.code).toBe("operator_approval_required");
    expect(otherComputer.error).toContain("dev-laptop");
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("keeps folder reach for harnesses that have a folder sandbox (Claude Code) on start and resume even after Antigravity is approved on that computer", async () => {
    // Approve coder on dev-workstation via the Antigravity card.
    const { deps } = makeStartDeps();
    await startHarnessTeammate(
      { agentId: "coder", runOn: "antigravity", title: "t", message: "m" },
      { agentSessionKey: MAIN_SESSION, config: cfg, operatorDeviceTurn: OPERATOR_TURN },
      deps,
    );
    const [card] = listPermissionRequests({ status: "pending" });
    await resolvePermissionRequest({ id: card.id, decision: "approve", resolvedBy: "operator" });

    expect(resolveOrdinaryHarnessComputerReach({ agentId: "coder", nodeId: NODE_A, harness: "antigravity" })).toBe(
      "computer",
    );
    expect(resolveOrdinaryHarnessComputerReach({ agentId: "coder", nodeId: NODE_A, harness: "claude" })).toBe("folder");

    // On a Linux paired computer, Claude Code still starts and resumes with reach="folder" (sandbox stays ON).
    const claudeCheck = checkHarnessComputer({
      definition: HARNESSES.claude,
      computer: {
        name: "dev-workstation",
        nodeId: NODE_A,
        reach: resolveOrdinaryHarnessComputerReach({ agentId: "coder", nodeId: NODE_A, harness: "claude" }),
        ordinaryAgent: true,
      },
      facts: { connected: true, platform: "linux", relay: true, displayName: "dev-workstation" },
      agentId: "coder",
    });
    expect(claudeCheck).toEqual({ ok: true, reach: "folder" });

    // A harness-reach card naming a folder-sandboxed harness (Claude) is refused.
    const claudeCardProblem = checkHarnessReachRequest(
      "coder",
      {
        kind: "harness-reach",
        from: "folder",
        to: "anything",
        machine: "dev-workstation",
        harness: "claude",
        nodeId: NODE_A,
      },
      { getHarness: getAgentHarness, readMachine, config: () => cfg },
    );
    expect(claudeCardProblem).toContain("enforces folder-only reach");
  });

  it("binds the pending harness-reach card to nodeId so swapping the computer name invalidates approval", async () => {
    // Ordinary-agent harness-reach cards require a non-empty nodeId.
    expect(
      normalizePermissionRequestChange({
        kind: "harness-reach",
        from: "folder",
        to: "anything",
        machine: "dev-workstation",
        harness: "antigravity",
      }).ok,
    ).toBe(false);
    expect(
      normalizePermissionRequestChange({
        kind: "harness-reach",
        from: "folder",
        to: "anything",
        machine: "dev-workstation",
        harness: "antigravity",
        nodeId: NODE_A,
      }),
    ).toEqual({
      ok: true,
      change: {
        kind: "harness-reach",
        from: "folder",
        to: "anything",
        machine: "dev-workstation",
        harness: "antigravity",
        nodeId: NODE_A,
      },
    });

    const { deps } = makeStartDeps();
    const opts = { agentSessionKey: MAIN_SESSION, config: cfg, operatorDeviceTurn: OPERATOR_TURN };
    const asked = await startHarnessTeammate(
      { agentId: "coder", runOn: "antigravity", title: "t", message: "m" },
      opts,
      deps,
    );
    expect(asked.status).toBe("error");
    expect(asked.code).toBe("operator_approval_required");

    const pending = listPermissionRequests({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0].change).toMatchObject({
      kind: "harness-reach",
      machine: "dev-workstation",
      harness: "antigravity",
      nodeId: NODE_A,
    });

    // While the card is waiting, a new computer takes the name "dev-workstation".
    const NODE_C = "node-replacement-gamma-3333";
    await changeMachine("dev-workstation", () => ({
      write: {
        name: "dev-workstation",
        kind: "sidekick",
        nodeId: NODE_C,
        setup: [],
        notes: "",
        provenance: PROV,
      },
      result: true,
    }));

    // Approving the pending card fails stale and grants consent to neither NODE_A nor NODE_C.
    const resolved = await resolvePermissionRequest({
      id: pending[0].id,
      decision: "approve",
      resolvedBy: "operator",
      resolvedAsOperator: true,
    });
    expect(resolved).toMatchObject({
      ok: false,
      reason: expect.stringContaining("different paired computer"),
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_C })).toBe(false);
  });

  it("refuses without starting when denied, and keeps sandboxed, public, no-shell, and harness agents unchanged", async () => {
    const { deps, spawn } = makeStartDeps();
    const opts = { agentSessionKey: MAIN_SESSION, config: cfg, operatorDeviceTurn: OPERATOR_TURN };

    // Operator denies the card -> consent stays false, nothing started.
    await startHarnessTeammate({ agentId: "coder", runOn: "antigravity", title: "t", message: "m" }, opts, deps);
    const [card] = listPermissionRequests({ status: "pending" });
    await resolvePermissionRequest({ id: card.id, decision: "deny", resolvedBy: "operator" });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);
    expect(spawn).not.toHaveBeenCalled();

    // Sandboxed, public, and no-shell ordinary agents stay refused with zero cards raised.
    for (const blocked of ["jailbot", "publicbot", "noshell"]) {
      const res = await startHarnessTeammate(
        { agentId: blocked, runOn: "antigravity", title: "t", message: "m" },
        opts,
        deps,
      );
      expect(res.status).toBe("error");
      expect(res.code).not.toBe("operator_approval_required");
    }
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(0);

    // Existing harness agents keep their own checkHarnessComputer message ("on its page").
    await setAgentHarness({
      ...defaultAgentHarnessRow("harness-dev", "antigravity"),
      machine: "dev-workstation",
      reach: "folder",
    });
    const harnessAgentVerdict = checkHarnessComputer({
      definition: HARNESSES.antigravity,
      computer: { name: "dev-workstation", nodeId: NODE_A, reach: "folder" },
      facts: { connected: true, platform: "linux", relay: true, displayName: "dev-workstation" },
      agentId: "harness-dev",
    });
    expect(harnessAgentVerdict.ok).toBe(false);
    if (!harnessAgentVerdict.ok) {
      expect(harnessAgentVerdict.error).toContain("on its page");
    }
  });

  it("blocks self-grant by agents, helpers, outside turns, and corrupt consent files", async () => {
    const { deps, spawn } = makeStartDeps({ drives: () => false });

    // Outside turn is refused before raising any card.
    const outsideRes = await startHarnessTeammate(
      { agentId: "coder", runOn: "antigravity", title: "t", message: "m" },
      { agentSessionKey: OUTSIDE_TURN.sessionKey, config: cfg, operatorDeviceTurn: OUTSIDE_TURN },
      deps,
    );
    expect(outsideRes.status).toBe("forbidden");
    expect(spawn).not.toHaveBeenCalled();
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(0);

    // Even if drives were stubbed true, askForAccess refuses non-operator turns and raises no card.
    const { deps: drivesTrueDeps } = makeStartDeps({ drives: () => true });
    const contactStart = await startHarnessTeammate(
      { agentId: "coder", runOn: "antigravity", title: "t", message: "m" },
      { agentSessionKey: OUTSIDE_TURN.sessionKey, config: cfg, operatorDeviceTurn: OUTSIDE_TURN },
      drivesTrueDeps,
    );
    expect(contactStart.status).toBe("forbidden");
    expect(contactStart.error).toContain("no folder sandbox on this computer");
    expect(contactStart.error).not.toContain("dev-workstation");
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(0);

    // When no card can be raised, the operator reads its reason and a sandboxed starter a general one.
    const { deps: noCardDeps } = makeStartDeps({
      askForAccess: async () => ({ ok: false, message: "Refused: dev-workstation is no longer a paired computer." }),
    });
    const startWithoutCard = (sandboxed: boolean) =>
      startHarnessTeammate(
        { agentId: "coder", runOn: "antigravity", title: "t", message: "m" },
        { agentSessionKey: MAIN_SESSION, config: cfg, operatorDeviceTurn: OPERATOR_TURN, sandboxed },
        noCardDeps,
      );
    expect((await startWithoutCard(false)).error).toContain("dev-workstation is no longer a paired computer");
    const hidden = await startWithoutCard(true);
    expect(hidden.error).toContain("The operator could not be asked.");
    expect(hidden.error).not.toContain("dev-workstation");

    // When the switched harness's agent-use switch is off, a sandboxed starter reads general words.
    const { deps: agentUseOffDeps } = makeStartDeps({
      agentUse: {
        readFacts: async () => ({
          kind: "fixed",
          accountWords: "Google Antigravity account",
          computer: "dev-workstation",
          home: "work-home",
          allowed: false,
        }),
      },
    });
    const startWithAgentUseOff = (sandboxed: boolean) =>
      startHarnessTeammate(
        { agentId: "coder", runOn: "antigravity", title: "t", message: "m" },
        { agentSessionKey: MAIN_SESSION, config: cfg, operatorDeviceTurn: OPERATOR_TURN, sandboxed },
        agentUseOffDeps,
      );
    const operatorAgentUse = await startWithAgentUseOff(false);
    expect(operatorAgentUse.status).toBe("forbidden");
    expect(operatorAgentUse.error).toContain("dev-workstation (~/work-home)");
    const hiddenAgentUse = await startWithAgentUseOff(true);
    expect(hiddenAgentUse.status).toBe("forbidden");
    expect(hiddenAgentUse.error).toContain("on a paired computer");
    expect(hiddenAgentUse.error).not.toContain("dev-workstation");
    expect(hiddenAgentUse.error).not.toContain("work-home");

    // An agent cannot use permission_request tool to raise or approve harness-reach.
    const permTool = createPermissionRequestTool({
      agentId: "coder",
      sessionKey: MAIN_SESSION,
      operatorDeviceTurn: OPERATOR_TURN,
    });
    const toolRes = await permTool.execute("c1", {
      agentId: "coder",
      kind: "harness-reach",
      from: "folder",
      to: "anything",
      machine: "dev-workstation",
      harness: "antigravity",
      reason: "self-approve",
    });
    expect(JSON.stringify(toolRes)).toContain("Refused");
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(0);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);

    // Corrupt consent file fails closed.
    fs.writeFileSync(resolveOrdinaryHarnessComputerConsentPath(), "{not-valid-json", "utf8");
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);
  });

  it("ends consent on agent deletion, computer removal, and operator revocation RPC (blocking new starts and resumes)", async () => {
    const { deps, spawn } = makeStartDeps();
    const opts = { agentSessionKey: MAIN_SESSION, config: cfg, operatorDeviceTurn: OPERATOR_TURN };

    // Grant via operator card.
    await startHarnessTeammate({ agentId: "coder", runOn: "antigravity", title: "t", message: "m" }, opts, deps);
    const [card] = listPermissionRequests({ status: "pending" });
    await resolvePermissionRequest({ id: card.id, decision: "approve", resolvedBy: "operator" });
    expect(listOrdinaryHarnessComputerConsents({ agentId: "coder" })).toHaveLength(1);

    // Operator-only RPCs: agent config writer cannot revoke; operator can list and revoke.
    const handlers = new Map<
      string,
      (call: {
        params?: unknown;
        client?: GatewayClient | null;
        respond: (ok: boolean, payload?: unknown) => void;
      }) => Promise<void> | void
    >();
    registerHarnessAgentRpcs({ registerGatewayMethod: (name, handler) => handlers.set(name, handler) });
    const callRpc = async (method: string, params: unknown, client?: GatewayClient | null) => {
      let out: { ok: boolean; payload: Record<string, unknown> } | undefined;
      await handlers.get(method)?.({
        params,
        client,
        respond: (ok, payload) => {
          out = { ok, payload: (payload ?? {}) as Record<string, unknown> };
        },
      });
      return out!;
    };

    const operatorClient: GatewayClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        role: "operator",
        scopes: [ADMIN_SCOPE],
        client: {
          id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
          displayName: "Arc Web UI",
          version: "1.0.0",
          platform: "web",
          mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        },
      },
    };
    const loopbackBackendClient: GatewayClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        role: "operator",
        scopes: [ADMIN_SCOPE],
        client: {
          id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
          displayName: "Player One Internal Network",
          version: "1.0.0",
          platform: "linux",
          mode: GATEWAY_CLIENT_MODES.BACKEND,
        },
      },
    };

    expect(await callRpc("agent.harnessComputerConsent.list", { agentId: "coder" }, null)).toMatchObject({
      ok: false,
      payload: { error: "operator_only" },
    });
    expect(
      await callRpc("agent.harnessComputerConsent.list", { agentId: "coder" }, loopbackBackendClient),
    ).toMatchObject({
      ok: false,
      payload: { error: "operator_only" },
    });

    const listed = await callRpc("agent.harnessComputerConsent.list", { agentId: "coder" }, operatorClient);
    expect(listed.ok).toBe(true);
    expect((listed.payload.consents as unknown[]).length).toBe(1);

    const agentWriterClient: GatewayClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        client: {
          id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
          displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
          version: "1.0.0",
          platform: "linux",
          mode: GATEWAY_CLIENT_MODES.BACKEND,
        },
      },
    };
    for (const nonOwner of [null, agentWriterClient, loopbackBackendClient]) {
      const refusedRevoke = await callRpc(
        "agent.harnessComputerConsent.revoke",
        { agentId: "coder", machine: "dev-workstation" },
        nonOwner,
      );
      expect(refusedRevoke.ok).toBe(false);
      expect(refusedRevoke.payload.error).toBe("operator_only");
    }
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(true);

    const operatorRevoke = await callRpc(
      "agent.harnessComputerConsent.revoke",
      {
        agentId: "coder",
        machine: "dev-workstation",
      },
      operatorClient,
    );
    expect(operatorRevoke).toEqual({
      ok: true,
      payload: { agentId: "coder", nodeId: NODE_A, revoked: 1 },
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);

    // Existing open session resume is now refused!
    const chatKey = "agent:coder:chat:dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const builtTarget = createSessionTarget({
      sessionKey: chatKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-workstation", nodeId: NODE_A },
      signIn: { home: "d1" },
      recordedAt: 1,
    });
    expect(builtTarget.ok).toBe(true);
    if (!builtTarget.ok) {
      return;
    }
    const entry: SessionEntry = {
      sessionId: "s-revoked",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "antigravity",
        runtimeSessionName: "r-revoked",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: builtTarget.target,
    };
    const openDeps: OpenHarnessChatDeps = { initialize: async () => {}, store: authStore };
    const resumed = await openHarnessAgentChat(
      { cfg, sessionKey: chatKey, readEntry: () => entry, byPerson: true },
      openDeps,
    );
    expect(resumed.kind).toBe("refused");
    if (resumed.kind === "refused") {
      expect(resumed.message).toContain("Ask another agent in one of your chats");
      expect(resumed.message).not.toContain("approve the access card again");
    }

    // Re-approve, then delete the agent -> consent is removed so a new agent with the same id must ask again.
    await startHarnessTeammate({ agentId: "coder", runOn: "antigravity", title: "t", message: "m" }, opts, deps);
    const [card2] = listPermissionRequests({ status: "pending" });
    await resolvePermissionRequest({ id: card2.id, decision: "approve", resolvedBy: "operator" });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(true);

    await removeAgentRecord("coder", { store: null });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);

    const afterRecreate = await startHarnessTeammate(
      { agentId: "coder", runOn: "antigravity", title: "t", message: "m" },
      opts,
      deps,
    );
    expect(afterRecreate.status).toBe("error");
    expect(afterRecreate.code).toBe("operator_approval_required");
    expect(spawn).not.toHaveBeenCalled();

    // Re-approve, then remove the paired computer -> consent for that nodeId is removed too.
    const [card3] = listPermissionRequests({ status: "pending" });
    await resolvePermissionRequest({ id: card3.id, decision: "approve", resolvedBy: "operator" });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(true);

    const removedMachine = await removeMachine("dev-workstation", { now: Date.now, sessionLabel: () => undefined });
    expect(removedMachine.ok).toBe(true);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);
  });

  it("gives a person starting a new chat a non-circular refusal before approval, then opens cleanly after approval", async () => {
    const initialize = vi.fn(async () => {});
    const openDeps: OpenHarnessChatDeps = { initialize, store: authStore };
    const newChatKey = "agent:coder:chat:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

    // Before approval: new chat has no existingEntry -> refused without raising a phantom card, naming the working step.
    const before = await openHarnessAgentChat(
      { cfg, sessionKey: newChatKey, readEntry: () => undefined, byPerson: true, requestedHarness: "antigravity" },
      openDeps,
    );
    expect(before.kind).toBe("refused");
    if (before.kind === "refused") {
      expect(before.message).toContain("without a sandbox");
      expect(before.message).toContain("change anything on dev-workstation");
      expect(before.message).toContain("Ask another agent in one of your chats");
      expect(before.message).toContain("approve the access card there once");
      expect(before.message).not.toContain("Approve the card in this chat");
    }
    expect(initialize).not.toHaveBeenCalled();
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(0);

    // Operator approves via another agent's teammate start card.
    const { deps } = makeStartDeps();
    const opts = { agentSessionKey: MAIN_SESSION, config: cfg, operatorDeviceTurn: OPERATOR_TURN };
    await startHarnessTeammate({ agentId: "coder", runOn: "antigravity", title: "t", message: "m" }, opts, deps);
    const [card] = listPermissionRequests({ status: "pending" });
    const approved = await resolvePermissionRequest({
      id: card.id,
      decision: "approve",
      resolvedBy: "operator",
      resolvedAsOperator: true,
    });
    expect(approved.ok).toBe(true);

    // Now the person's new chat opens cleanly without any second card.
    const after = await openHarnessAgentChat(
      { cfg, sessionKey: newChatKey, readEntry: () => undefined, byPerson: true, requestedHarness: "antigravity" },
      openDeps,
    );
    expect(after.kind).toBe("opened");
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(0);
  });

  it("revokes consent on device unpair/forget/forgetStale so re-pairing the same nodeId does not restore it", async () => {
    const { deps, spawn } = makeStartDeps();
    const opts = { agentSessionKey: MAIN_SESSION, config: cfg, operatorDeviceTurn: OPERATOR_TURN };

    // Pair NODE_A in the device-pairing store, then grant consent for coder on NODE_A.
    const pairReq1 = await requestDevicePairing(
      { deviceId: NODE_A, publicKey: "pk-node-a-1", role: "node", displayName: "dev-workstation" },
      stateDir,
    );
    await approveDevicePairing(pairReq1.request.requestId, stateDir);

    await startHarnessTeammate({ agentId: "coder", runOn: "antigravity", title: "t", message: "m" }, opts, deps);
    const [card1] = listPermissionRequests({ status: "pending" });
    await resolvePermissionRequest({ id: card1.id, decision: "approve", resolvedBy: "operator" });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(true);

    // Forget (non-revoking unpair, e.g. device.pair.forget or node.unpair.self) clears consent.
    const forgotten = await removePairedDevice(NODE_A, stateDir, { revoke: false });
    expect(forgotten?.deviceId).toBe(NODE_A);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);

    // Re-pairing the same nodeId does NOT bring the old consent back; a fresh card is required.
    const pairReq2 = await requestDevicePairing(
      { deviceId: NODE_A, publicKey: "pk-node-a-1", role: "node", displayName: "dev-workstation" },
      stateDir,
    );
    await approveDevicePairing(pairReq2.request.requestId, stateDir);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);

    const afterRepair = await startHarnessTeammate(
      { agentId: "coder", runOn: "antigravity", title: "t", message: "m" },
      opts,
      deps,
    );
    expect(afterRepair.status).toBe("error");
    expect(afterRepair.code).toBe("operator_approval_required");
    expect(spawn).not.toHaveBeenCalled();

    // Approve again, then verify forgetStaleDevices also clears consent.
    const [card2] = listPermissionRequests({ status: "pending" });
    await resolvePermissionRequest({ id: card2.id, decision: "approve", resolvedBy: "operator" });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(true);

    const stale = await forgetStaleDevices({
      baseDir: stateDir,
      now: Date.now() + 365 * 86_400_000,
      connectedDeviceIds: new Set(),
    });
    expect(stale.forgotten).toContain(NODE_A);
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A })).toBe(false);
  });

  it("stops live sessions, blocks warm handles, and cuts off MCP standing after revoke or unpair", async () => {
    const agyKey = "agent:coder:acp:55555555-5555-4555-8555-555555555555";
    const claudeKey = "agent:coder:acp:66666666-6666-4666-8666-666666666666";

    const agyTarget = createSessionTarget({
      sessionKey: agyKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-workstation", nodeId: NODE_A },
      signIn: { home: "d1" },
      recordedAt: 1,
    });
    const claudeTarget = createSessionTarget({
      sessionKey: claudeKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(agyTarget.ok && claudeTarget.ok).toBe(true);
    if (!agyTarget.ok || !claudeTarget.ok) {
      return;
    }

    const agyHandleName = encodeHarnessHandle({
      name: agyKey,
      agent: "antigravity",
      cwd: "/tmp/coder",
      mode: "persistent",
      computer: { name: "dev-workstation", nodeId: NODE_A, reach: "computer", home: "d1" },
    });
    const claudeHandleName = encodeHarnessHandle({
      name: claudeKey,
      agent: "claude",
      cwd: "/tmp/coder",
      mode: "persistent",
    });

    const entries = new Map<string, SessionEntry>([
      [
        agyKey,
        {
          sessionId: "s-agy-live",
          updatedAt: 1,
          acp: {
            backend: "arc",
            agent: "antigravity",
            runtimeSessionName: agyHandleName,
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1,
          },
          sessionTarget: agyTarget.target,
        },
      ],
      [
        claudeKey,
        {
          sessionId: "s-claude-live",
          updatedAt: 1,
          acp: {
            backend: "arc",
            agent: "claude",
            runtimeSessionName: claudeHandleName,
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1,
          },
          sessionTarget: claudeTarget.target,
        },
      ],
    ]);

    const closeMock = vi.fn(async (_input: { handle: AcpRuntimeHandle; reason: string }) => {});
    const runTurnMock = vi.fn(() => (async function* () {})());
    const runtime: AcpRuntime = {
      ensureSession: vi.fn(async (input) => ({
        sessionKey: input.sessionKey,
        backend: "arc",
        runtimeSessionName: input.sessionKey === agyKey ? agyHandleName : claudeHandleName,
      })),
      runTurn: runTurnMock,
      cancel: vi.fn(async () => {}),
      close: closeMock,
      routesThroughEndpoint: () => true,
    };

    const manager = new AcpSessionManager({
      ...DEFAULT_ACP_MANAGER_DEPS,
      listAcpSessions: async () => [],
      readSessionEntry: ({ cfg: entryCfg, sessionKey }) => {
        const entry = entries.get(sessionKey);
        if (!entry) {
          return null;
        }
        const effectiveCfg = entryCfg ?? cfg;
        return {
          cfg: effectiveCfg,
          storePath: resolveStorePath(effectiveCfg.session?.store, { agentId: "coder" }),
          sessionKey,
          storeSessionKey: sessionKey,
          entry,
          acp: entry.acp,
        };
      },
      upsertSessionMeta: async ({ sessionKey, mutate }) => {
        const current = entries.get(sessionKey);
        const nextAcp = mutate(current?.acp, current);
        if (nextAcp === undefined || nextAcp === null) {
          return current ?? null;
        }
        const updated: SessionEntry = {
          ...(current ?? { sessionId: `s-${sessionKey}`, updatedAt: 1 }),
          acp: nextAcp,
        };
        entries.set(sessionKey, updated);
        return updated;
      },
      requireRuntimeBackend: () => ({ id: "arc", runtime }),
      isInArc: async () => false,
      loadArcWorkerSkill: async () => undefined,
      harnessEndpoint: {
        ...DEFAULT_ACP_MANAGER_DEPS.harnessEndpoint,
        poolAllowed: async () => ({ ok: true }),
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "claude-opus-5-5", served: [] }),
        ensureKey: async () => true,
        endKey: async () => {},
        ownSignInAccount: async () => undefined,
      },
      harnessSessionStart: async ({ sessionKey }) => ({
        additionalDirectories: [],
        readOnly: false,
        ...(sessionKey === agyKey
          ? {
              computer: { name: "dev-workstation", nodeId: NODE_A, reach: "computer", ordinaryAgent: true, home: "d1" },
            }
          : {}),
      }),
      harnessAgentRouting: async (sessionKey) =>
        sessionKey === agyKey ? { machine: "dev-workstation", signInHome: "d1" } : undefined,
    });

    const acpCfg: PlayerOneConfig = {
      ...cfg,
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    try {
      acpManagerTesting.setAcpSessionManagerForTests(manager);

      // 1. Grant consent and open warm handles for both Antigravity and Claude Code on NODE_A.
      grantOrdinaryHarnessComputerConsent({
        agentId: "coder",
        nodeId: NODE_A,
        machine: "dev-workstation",
        approvedBy: "operator",
      });
      await manager.initializeSession({
        cfg: acpCfg,
        sessionKey: agyKey,
        agent: "antigravity",
        mode: "persistent",
        backendId: "arc",
      });
      await manager.initializeSession({
        cfg: acpCfg,
        sessionKey: claudeKey,
        agent: "claude",
        mode: "persistent",
        backendId: "arc",
      });

      const agyPrincipal = {
        credentialId: "hs_agy",
        sessionKey: agyKey,
        agentId: "coder",
        agent: "antigravity",
      };
      const claudePrincipal = {
        credentialId: "hs_claude",
        sessionKey: claudeKey,
        agentId: "coder",
        agent: "claude",
      };

      expect(
        readHarnessSessionStanding(agyPrincipal, {
          readEntry: (key) => entries.get(key),
          loadConfig: () => acpCfg,
        }),
      ).toMatchObject({ ok: true });
      expect(
        harnessSessionKeyAuthority({ sessionKey: agyKey, entry: entries.get(agyKey), agentId: "coder", cfg: acpCfg }),
      ).toBe("allowed");
      expect(isAuthorizedAcpSession(agyKey, entries.get(agyKey), acpCfg)).toBe(true);

      // 2. Direct consent revoke (even before manager cleanup): MCP standing, authority, and warm handle next turn all fail closed!
      revokeOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A, reason: "test_revoke" });
      expect(
        readHarnessSessionStanding(agyPrincipal, {
          readEntry: (key) => entries.get(key),
          loadConfig: () => acpCfg,
        }),
      ).toEqual({ ok: false, reason: "harness_off" });
      expect(
        harnessSessionKeyAuthority({ sessionKey: agyKey, entry: entries.get(agyKey), agentId: "coder", cfg: acpCfg }),
      ).toBe("refused");
      expect(isAuthorizedAcpSession(agyKey, entries.get(agyKey), acpCfg)).toBe(false);

      const afterRevoke = manager.runTurn({
        cfg: acpCfg,
        sessionKey: agyKey,
        text: "continue work",
        mode: "prompt",
        requestId: "req-after-revoke",
      });
      await expect(afterRevoke).rejects.toThrow(/missing or was revoked/u);
      await expect(afterRevoke).rejects.not.toThrow(/dev-workstation/u);
      expect(runTurnMock).not.toHaveBeenCalled();
      expect(closeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          handle: expect.objectContaining({ sessionKey: agyKey }),
          reason: "ordinary-computer-consent-revoked",
        }),
      );

      // Folder-sandboxed Claude Code session on the same computer stays authorized.
      expect(
        readHarnessSessionStanding(claudePrincipal, {
          readEntry: (key) => entries.get(key),
          loadConfig: () => acpCfg,
        }),
      ).toMatchObject({ ok: true });
      expect(
        harnessSessionKeyAuthority({
          sessionKey: claudeKey,
          entry: entries.get(claudeKey),
          agentId: "coder",
          cfg: acpCfg,
        }),
      ).toBe("allowed");

      // 3. Re-grant, warm up Antigravity again, then revoke via RPC -> immediately closes Antigravity handle and leaves Claude Code alone.
      closeMock.mockClear();
      grantOrdinaryHarnessComputerConsent({
        agentId: "coder",
        nodeId: NODE_A,
        machine: "dev-workstation",
        approvedBy: "operator",
      });
      await manager.initializeSession({
        cfg: acpCfg,
        sessionKey: agyKey,
        agent: "antigravity",
        mode: "persistent",
        backendId: "arc",
      });

      const handlers = new Map<
        string,
        (call: {
          params?: unknown;
          client?: GatewayClient | null;
          respond: (ok: boolean, payload?: unknown) => void;
        }) => Promise<void> | void
      >();
      const operatorClient: GatewayClient = {
        connect: {
          minProtocol: 1,
          maxProtocol: 1,
          role: "operator",
          scopes: ["operator.admin"],
          client: {
            id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
            version: "1.0.0",
            platform: "web",
            mode: GATEWAY_CLIENT_MODES.WEBCHAT,
          },
        },
      };
      registerHarnessAgentRpcs({ registerGatewayMethod: (name, handler) => handlers.set(name, handler) });
      await handlers.get("agent.harnessComputerConsent.revoke")?.({
        params: { agentId: "coder", nodeId: NODE_A },
        client: operatorClient,
        respond: () => {},
      });
      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(closeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          handle: expect.objectContaining({ sessionKey: agyKey }),
          reason: "ordinary-computer-consent-revoked",
        }),
      );

      // 4. Re-grant, pair NODE_A, warm up Antigravity again, then unpair NODE_A -> immediately closes Antigravity handle.
      closeMock.mockClear();
      grantOrdinaryHarnessComputerConsent({
        agentId: "coder",
        nodeId: NODE_A,
        machine: "dev-workstation",
        approvedBy: "operator",
      });
      const pairReq = await requestDevicePairing(
        { deviceId: NODE_A, publicKey: "pk-live-unpair", role: "node", displayName: "dev-workstation" },
        stateDir,
      );
      await approveDevicePairing(pairReq.request.requestId, stateDir);
      await manager.initializeSession({
        cfg: acpCfg,
        sessionKey: agyKey,
        agent: "antigravity",
        mode: "persistent",
        backendId: "arc",
      });

      await removePairedDevice(NODE_A, stateDir, { revoke: false });
      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(closeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          handle: expect.objectContaining({ sessionKey: agyKey }),
          reason: "device-unpaired",
        }),
      );
    } finally {
      acpManagerTesting.resetAcpSessionManagerForTests();
    }
  });

  it("cuts pre-active turn startup, revokes endpoint keys immediately on active turns, and stops in-flight initializeSession on consent revocation", async () => {
    const agyKey = "agent:coder:chat:88888888-8888-4888-8888-888888888888";
    const agyHandleName = encodeHarnessHandle({
      name: agyKey,
      agent: "antigravity",
      cwd: "/tmp/coder",
      mode: "persistent",
      computer: { name: "dev-workstation", nodeId: NODE_A, reach: "computer", home: "d1" },
    });
    const agyTarget = createSessionTarget({
      sessionKey: agyKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-workstation", nodeId: NODE_A },
      signIn: { home: "d1" },
      recordedAt: 1,
    });
    expect(agyTarget.ok).toBe(true);
    if (!agyTarget.ok) {
      return;
    }

    const entries = new Map<string, SessionEntry>([
      [
        agyKey,
        {
          sessionId: "s-agy-race",
          updatedAt: 1,
          acp: {
            backend: "arc",
            agent: "antigravity",
            runtimeSessionName: agyHandleName,
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1,
          },
          sessionTarget: agyTarget.target,
        },
      ],
    ]);

    const closeMock = vi.fn(async (_input: { handle: AcpRuntimeHandle; reason: string }) => {});
    const ensureSessionMock = vi.fn(async (input: { sessionKey: string }) => ({
      sessionKey: input.sessionKey,
      backend: "arc",
      runtimeSessionName: agyHandleName,
    }));
    const runTurnMock = vi.fn(
      (_input: { signal?: AbortSignal }): AsyncIterable<AcpRuntimeEvent> => (async function* () {})(),
    );
    const poolAllowedMock = vi.fn(async () => ({ ok: true as const }));
    const endKeyMock = vi.fn(async (_sessionKey: string, _reason?: string) => {});

    const runtime: AcpRuntime = {
      ensureSession: ensureSessionMock,
      runTurn: runTurnMock,
      setConfigOption: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      close: closeMock,
      routesThroughEndpoint: () => true,
    };

    const manager = new AcpSessionManager({
      ...DEFAULT_ACP_MANAGER_DEPS,
      listAcpSessions: async () => [],
      readSessionEntry: ({ cfg: entryCfg, sessionKey }) => {
        const entry = entries.get(sessionKey);
        if (!entry) {
          return null;
        }
        const effectiveCfg = entryCfg ?? cfg;
        return {
          cfg: effectiveCfg,
          storePath: resolveStorePath(effectiveCfg.session?.store, { agentId: "coder" }),
          sessionKey,
          storeSessionKey: sessionKey,
          entry,
          acp: entry.acp,
        };
      },
      upsertSessionMeta: async ({ sessionKey, mutate }) => {
        const current = entries.get(sessionKey);
        const nextAcp = mutate(current?.acp, current);
        if (nextAcp === undefined || nextAcp === null) {
          return current ?? null;
        }
        const updated: SessionEntry = {
          ...(current ?? { sessionId: `s-${sessionKey}`, updatedAt: 1 }),
          acp: nextAcp,
        };
        entries.set(sessionKey, updated);
        return updated;
      },
      requireRuntimeBackend: () => ({ id: "arc", runtime }),
      isInArc: async () => false,
      loadArcWorkerSkill: async () => undefined,
      harnessEndpoint: {
        ...DEFAULT_ACP_MANAGER_DEPS.harnessEndpoint,
        poolAllowed: poolAllowedMock,
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "claude-opus-5-5", served: [] }),
        ensureKey: async () => true,
        endKey: endKeyMock,
        ownSignInAccount: async () => undefined,
      },
      harnessSessionStart: async () => ({
        additionalDirectories: [],
        readOnly: false,
        computer: { name: "dev-workstation", nodeId: NODE_A, reach: "computer", ordinaryAgent: true, home: "d1" },
      }),
      harnessAgentRouting: async () => ({ machine: "dev-workstation", signInHome: "d1" }),
    });

    const acpCfg: PlayerOneConfig = {
      ...cfg,
      acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
    };

    try {
      acpManagerTesting.setAcpSessionManagerForTests(manager);

      // 1. Revocation during pre-activeTurnBySession turn startup (while routeHarnessEndpoint awaits poolAllowed):
      //    workEndsBySession is bumped, endpoint key is revoked immediately, turn starts aborted and settles cancelled, and handle closes.
      grantOrdinaryHarnessComputerConsent({
        agentId: "coder",
        nodeId: NODE_A,
        machine: "dev-workstation",
        approvedBy: "operator",
      });
      await manager.initializeSession({
        cfg: acpCfg,
        sessionKey: agyKey,
        agent: "antigravity",
        mode: "persistent",
        backendId: "arc",
      });

      let inCredSetup!: () => void;
      let releaseCredSetup!: () => void;
      const credSetupReached = new Promise<void>((resolve) => {
        inCredSetup = resolve;
      });
      poolAllowedMock.mockImplementationOnce(async () => {
        inCredSetup();
        await new Promise<void>((resolve) => {
          releaseCredSetup = resolve;
        });
        return { ok: true };
      });
      const abortedAtStart: boolean[] = [];
      runTurnMock.mockImplementationOnce((turnInput) => {
        abortedAtStart.push(turnInput.signal?.aborted === true);
        return (async function* () {
          yield { type: "done" as const, stopReason: "cancelled" };
        })();
      });
      endKeyMock.mockClear();
      closeMock.mockClear();
      let startupSettled: { failed: boolean; cancelled: boolean } | undefined;
      const startupTurn = manager.runTurn({
        cfg: acpCfg,
        sessionKey: agyKey,
        text: "start work",
        mode: "prompt",
        requestId: "req-startup-race",
        onTurnSettled: (outcome) => {
          startupSettled = outcome;
        },
      });
      await credSetupReached;

      revokeOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A, reason: "test_startup_revoke" });
      const endStartupPromise = manager.endOrdinaryHarnessSessionsOnComputer({
        agentId: "coder",
        nodeId: NODE_A,
        reason: "ordinary-computer-consent-revoked",
      });
      // Endpoint key is revoked immediately before the startup await even finishes.
      expect(endKeyMock).toHaveBeenCalledWith(agyKey, "session-gone");

      releaseCredSetup();
      await Promise.all([startupTurn, endStartupPromise]);
      expect(abortedAtStart).toEqual([true]);
      expect(startupSettled).toEqual({ failed: false, cancelled: true });
      expect(closeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          handle: expect.objectContaining({ sessionKey: agyKey }),
          reason: "ordinary-computer-consent-revoked",
        }),
      );

      // 2. Revocation during an active turn: endpoint key is revoked immediately and signal aborts before turn unwinds.
      grantOrdinaryHarnessComputerConsent({
        agentId: "coder",
        nodeId: NODE_A,
        machine: "dev-workstation",
        approvedBy: "operator",
      });
      await manager.initializeSession({
        cfg: acpCfg,
        sessionKey: agyKey,
        agent: "antigravity",
        mode: "persistent",
        backendId: "arc",
      });

      let inActiveTurn!: () => void;
      let releaseActiveTurn!: () => void;
      const activeTurnReached = new Promise<void>((resolve) => {
        inActiveTurn = resolve;
      });
      let activeSignal: AbortSignal | undefined;
      runTurnMock.mockImplementationOnce((turnInput) => {
        activeSignal = turnInput.signal;
        return (async function* () {
          inActiveTurn();
          await new Promise<void>((resolve) => {
            releaseActiveTurn = resolve;
          });
          yield { type: "done" as const, stopReason: "cancelled" };
        })();
      });
      endKeyMock.mockClear();
      closeMock.mockClear();
      let activeSettled: { failed: boolean; cancelled: boolean } | undefined;
      const activeTurnPromise = manager.runTurn({
        cfg: acpCfg,
        sessionKey: agyKey,
        text: "long work",
        mode: "prompt",
        requestId: "req-active-revoke",
        onTurnSettled: (outcome) => {
          activeSettled = outcome;
        },
      });
      await activeTurnReached;

      revokeOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A, reason: "test_active_revoke" });
      const endActivePromise = manager.endOrdinaryHarnessSessionsOnComputer({
        agentId: "coder",
        nodeId: NODE_A,
        reason: "ordinary-computer-consent-revoked",
      });
      expect(activeSignal?.aborted).toBe(true);
      expect(endKeyMock).toHaveBeenCalledWith(agyKey, "session-gone");

      releaseActiveTurn();
      await Promise.all([activeTurnPromise, endActivePromise]);
      expect(activeSettled).toEqual({ failed: false, cancelled: true });
      expect(closeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          handle: expect.objectContaining({ sessionKey: agyKey }),
          reason: "ordinary-computer-consent-revoked",
        }),
      );

      // 3. Revocation while initializeSession is awaiting runtime.ensureSession:
      //    initializeSession fails closed without caching, closes the late handle, and revokes the endpoint key.
      grantOrdinaryHarnessComputerConsent({
        agentId: "coder",
        nodeId: NODE_A,
        machine: "dev-workstation",
        approvedBy: "operator",
      });
      let inEnsure!: () => void;
      let releaseEnsure!: () => void;
      const ensureReached = new Promise<void>((resolve) => {
        inEnsure = resolve;
      });
      ensureSessionMock.mockImplementationOnce(async (input) => {
        inEnsure();
        await new Promise<void>((resolve) => {
          releaseEnsure = resolve;
        });
        return {
          sessionKey: input.sessionKey,
          backend: "arc",
          runtimeSessionName: agyHandleName,
        };
      });
      endKeyMock.mockClear();
      closeMock.mockClear();
      const initPromise = manager.initializeSession({
        cfg: acpCfg,
        sessionKey: agyKey,
        agent: "antigravity",
        mode: "persistent",
        backendId: "arc",
      });
      await ensureReached;

      revokeOrdinaryHarnessComputerConsent({ agentId: "coder", nodeId: NODE_A, reason: "test_init_revoke" });
      const endInitPromise = manager.endOrdinaryHarnessSessionsOnComputer({
        agentId: "coder",
        nodeId: NODE_A,
        reason: "ordinary-computer-consent-revoked",
      });
      expect(endKeyMock).toHaveBeenCalledWith(agyKey, "session-gone");

      releaseEnsure();
      await expect(initPromise).rejects.toThrow(/missing or was revoked/u);
      await expect(initPromise).rejects.not.toThrow(/dev-workstation/u);
      await endInitPromise;
      expect(closeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          handle: expect.objectContaining({ sessionKey: agyKey }),
          reason: "ordinary-computer-consent-revoked",
        }),
      );
      expect(
        await manager.endOrdinaryHarnessSessionsOnComputer({
          agentId: "coder",
          nodeId: NODE_A,
          reason: "ordinary-computer-consent-revoked",
        }),
      ).toBe(0);
    } finally {
      acpManagerTesting.resetAcpSessionManagerForTests();
    }
  });

  it("settles the same pool on fresh start and resume for ordinary agents, refuses pools outside project allowedPools, and leaves harness agents unchanged", async () => {
    const d1SignIn = machineSignInProfileId(NODE_A, "google-antigravity", "d1");
    const project = createProject({ name: "Pool Parity Project" });
    writeAccountPool({
      id: "project-pool",
      name: "Project Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [d1SignIn],
    });
    // A separate pool that forbids antigravity, bound as the global harness binding for antigravity.
    writeAccountPool({
      id: "agy-only-blocked",
      name: "Blocked Agy Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["claude"],
    });
    writeHarnessPoolRecord("antigravity", { accounts: [], poolId: "agy-only-blocked" });

    // Ordinary agent has no project pool override, so its Rule 5 fallback MUST use poolHarness="arc"
    // (Default Pool, which allows antigravity), NOT harnessPool:antigravity (which forbids antigravity).
    const ordinaryKey = "agent:coder:acp:22222222-2222-4222-8222-222222222222";
    const freshOrdinary = await checkHarnessSessionPoolAllowed({
      harness: "antigravity",
      cfg,
      sessionKey: ordinaryKey,
      entry: undefined,
    });
    expect(freshOrdinary).toEqual({ ok: true });

    const ordTarget = createSessionTarget({
      sessionKey: ordinaryKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-workstation", nodeId: NODE_A },
      signIn: { home: "d1" },
      recordedAt: 1,
    });
    expect(ordTarget.ok).toBe(true);
    if (!ordTarget.ok) {
      return;
    }
    const resumedOrdinary = await checkHarnessSessionPoolAllowed({
      harness: "antigravity",
      cfg,
      sessionKey: ordinaryKey,
      entry: {
        sessionId: "s-ord",
        updatedAt: 1,
        acp: {
          backend: "arc",
          agent: "antigravity",
          runtimeSessionName: "r-ord",
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
        sessionTarget: ordTarget.target,
      },
    });
    expect(resumedOrdinary).toEqual({ ok: true });

    // A pool outside the project's allowedPools cannot be used to admit antigravity on either fresh start or resume.
    // Persist the session entry in SessionStore (where resolveHarnessScopeForSession actually reads poolId/poolAssignedBy)
    // and prove the fence genuinely governs by flipping only allowedPools while keeping defaultPoolId blocking.
    updateProject(project.id, { defaultPoolId: "agy-only-blocked", allowedPools: ["agy-only-blocked"] });
    writeAgentPool("coder", "project-pool");
    const scopedKey = "agent:coder:acp:33333333-3333-4333-8333-333333333333";
    setSessionProjectId(scopedKey, project.id);
    const outsidePoolEntry: SessionEntry = {
      sessionId: "s-outside",
      updatedAt: 1,
      poolId: "project-pool",
      poolAssignedBy: "agent",
    };
    const coderStorePath = resolveStorePath(cfg.session?.store, { agentId: "coder" });
    await SessionStore.mutate(coderStorePath, scopedKey, () => outsidePoolEntry);

    const freshOutside = await checkHarnessSessionPoolAllowed({
      harness: "antigravity",
      cfg,
      sessionKey: scopedKey,
      entry: outsidePoolEntry,
    });
    expect(freshOutside.ok).toBe(false);
    if (!freshOutside.ok) {
      expect(freshOutside.code).toBe("pool_harness_not_allowed");
    }
    const resumeOutsideTarget = createSessionTarget({
      sessionKey: scopedKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-workstation", nodeId: NODE_A },
      signIn: { home: "d1" },
      recordedAt: 1,
    });
    expect(resumeOutsideTarget.ok).toBe(true);
    if (!resumeOutsideTarget.ok) {
      return;
    }
    const resumeOutsideEntry: SessionEntry = { ...outsidePoolEntry, sessionTarget: resumeOutsideTarget.target };
    await SessionStore.mutate(coderStorePath, scopedKey, () => resumeOutsideEntry);
    const resumeOutside = await checkHarnessSessionPoolAllowed({
      harness: "antigravity",
      cfg,
      sessionKey: scopedKey,
      entry: resumeOutsideEntry,
    });
    expect(resumeOutside.ok).toBe(false);
    if (!resumeOutside.ok) {
      expect(resumeOutside.code).toBe("pool_harness_not_allowed");
    }

    // Admitting "project-pool" into allowedPools (while keeping defaultPoolId blocking!) makes the exact same persisted
    // session settle "project-pool" and succeed on both fresh start and resume — proving the fence above was real.
    updateProject(project.id, { allowedPools: ["agy-only-blocked", "project-pool"] });
    const freshInside = await checkHarnessSessionPoolAllowed({
      harness: "antigravity",
      cfg,
      sessionKey: scopedKey,
      entry: outsidePoolEntry,
    });
    expect(freshInside).toEqual({ ok: true });
    const resumeInside = await checkHarnessSessionPoolAllowed({
      harness: "antigravity",
      cfg,
      sessionKey: scopedKey,
      entry: resumeOutsideEntry,
    });
    expect(resumeInside).toEqual({ ok: true });

    // Harness agent still settles through its own harnessPool:antigravity binding (unchanged!).
    await setAgentHarness({
      ...defaultAgentHarnessRow("harness-dev", "antigravity"),
      machine: "dev-workstation",
      reach: "computer",
    });
    const harnessKey = "agent:harness-dev:acp:44444444-4444-4444-8444-444444444444";
    const harnessFresh = await checkHarnessSessionPoolAllowed({
      harness: "antigravity",
      cfg,
      sessionKey: harnessKey,
      entry: undefined,
    });
    expect(harnessFresh.ok).toBe(false);
    if (!harnessFresh.ok) {
      expect(harnessFresh.code).toBe("pool_harness_not_allowed");
    }
  });
});
