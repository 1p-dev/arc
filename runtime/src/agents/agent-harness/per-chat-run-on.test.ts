import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { CallGatewayOptions } from "../../gateway/call.js";
import { validateAgentParams, validateChatSendParams } from "../../gateway/protocol/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import { createProject, linkEntity, setSessionProjectId, updateProject } from "../../projects/store.js";
import { createSessionTarget, readSessionTarget } from "../../sessions/session-target.js";
import type { SpawnAcpParams, SpawnAcpResult } from "../acp-spawn.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import type { DeliverSessionInputResult } from "../session-input/types.js";
import type { TeamChatRuntimeDeps } from "../team-chat/runtime-thread.js";
import { createAgentChatRuntime } from "../team-chat/runtime.js";
import { type StartHarnessDeps, startHarnessTeammate } from "../team-chat/start-harness.js";
import { setTeamChatDbPathForTests } from "../team-chat/thread-store.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { __resetGatewayUnfencedWarningsForTest } from "./gateway-unfenced-warning.js";
import { type OpenHarnessChatDeps, openHarnessAgentChat } from "./open-chat.js";
import { parseRequestedRunOn } from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;
const PREV_HOME = process.env.PLAYER_ONE_HOME;

let scratch = "";
let cfg: PlayerOneConfig = {};

function writeTestConfig(config: PlayerOneConfig): void {
  cfg = config;
  const configPath = path.join(scratch, "state", "1p.json");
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

beforeEach(async () => {
  closeRoutingStore();
  closePlayerOneDb();
  __resetGatewayUnfencedWarningsForTest();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "arc-per-chat-run-on-"));
  const stateDir = path.join(scratch, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setTeamChatDbPathForTests(path.join(stateDir, "team-chat.db"));
  flushRouterCaches();

  const plannerWs = path.join(stateDir, "workspaces", "planner");
  fs.mkdirSync(plannerWs, { recursive: true });
  writeTestConfig({
    acp: { enabled: true },
    session: { store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: {
      list: [
        { id: "main" },
        { id: "planner", workspace: plannerWs, tools: { profile: "coding" } },
        { id: "noshell", tools: { profile: "coding", deny: ["exec"] } },
        { id: "coder-a" },
      ],
    },
  });
  await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  setTeamChatDbPathForTests(null);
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
  if (PREV_HOME === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = PREV_HOME;
  }
  if (scratch) {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

describe("Commit 8: per-chat explicit runOn harness pick at start (no mid-chat move)", () => {
  it("parses runOn values strictly and validates agent/chat.send gateway schemas", () => {
    expect(parseRequestedRunOn(undefined)).toEqual({ ok: true, value: undefined });
    expect(parseRequestedRunOn("auto")).toEqual({ ok: true, value: undefined });
    expect(parseRequestedRunOn("CLAUDE")).toEqual({ ok: true, value: "claude" });
    expect(parseRequestedRunOn("arc")).toEqual({ ok: true, value: "arc" });
    expect(parseRequestedRunOn("bogus-harness").ok).toBe(false);

    expect(
      validateAgentParams({
        message: "hi",
        idempotencyKey: "k-1",
        sessionOverrides: { runOn: "claude" },
      }),
    ).toBe(true);
    expect(
      validateChatSendParams({
        sessionKey: "agent:planner:chat:11111111-1111-4111-8111-111111111111",
        message: "hi",
        idempotencyKey: "k-2",
        runOn: "claude",
      }),
    ).toBe(true);
  });

  it("honors explicit requestedHarness at start for ordinary and harness agents, refuses unallowed picks without fallback, and blocks mid-chat moves", async () => {
    const store = makeStore({
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3600_000 },
      "openai:sub": { type: "oauth", provider: "openai", access: "tok", expires: Date.now() + 3600_000 },
    });
    saveAuthProfileStore(store);

    const project = createProject({ name: "Pick Proj" });
    writeAccountPool({
      id: "pick-pool",
      name: "Pick Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub", "openai:sub"],
      allowedHarnesses: ["arc", "claude", "codex"],
    });
    updateProject(project.id, { defaultPoolId: "pick-pool", allowedPools: ["pick-pool"] });

    // 1) Ordinary agent with explicit requestedHarness="claude" and NO routing rule -> opens on Claude Code!
    const ordChat = "agent:planner:chat:11111111-1111-4111-8111-111111111111";
    setSessionProjectId(ordChat, project.id);
    const initialized: Array<{ sessionKey: string; agent: string }> = [];
    const recordOpenDeps: OpenHarnessChatDeps = {
      initialize: async (p) => {
        initialized.push({ sessionKey: p.sessionKey, agent: p.agent });
      },
      stampOperatorOrigin: async () => {},
      store,
    };
    const noopOpenDeps: OpenHarnessChatDeps = { initialize: async () => {}, store };
    const openedOrd = await openHarnessAgentChat(
      { cfg, sessionKey: ordChat, readEntry: () => undefined, byPerson: true, requestedHarness: "claude" },
      recordOpenDeps,
    );
    expect(openedOrd.kind).toBe("opened");
    expect(initialized).toEqual([{ sessionKey: ordChat, agent: "claude" }]);

    // 2) Harness agent on :acp: key with explicit requestedHarness="codex" and NO routing rule -> opens on Codex!
    const acpChat = "agent:coder-a:acp:22222222-2222-4222-8222-222222222222";
    setSessionProjectId(acpChat, project.id);
    const openedAcp = await openHarnessAgentChat(
      { cfg, sessionKey: acpChat, readEntry: () => undefined, byPerson: true, requestedHarness: "codex" },
      recordOpenDeps,
    );
    expect(openedAcp.kind).toBe("opened");
    expect(initialized.at(-1)).toEqual({ sessionKey: acpChat, agent: "codex" });

    // 3) Harness agent on non-ACP key with explicit requestedHarness="arc" -> records native target!
    const nativeChat = "agent:coder-a:chat:33333333-3333-4333-8333-333333333333";
    setSessionProjectId(nativeChat, project.id);
    const openedNative = await openHarnessAgentChat(
      { cfg, sessionKey: nativeChat, readEntry: () => undefined, byPerson: true, requestedHarness: "arc" },
      noopOpenDeps,
    );
    expect(openedNative).toEqual({ kind: "opened" });
    const storePath = resolveStorePath(cfg.session?.store, { agentId: "coder-a" });
    expect(readSessionTarget({ sessionKey: nativeChat, entry: SessionStore.get(storePath, nativeChat) })).toMatchObject(
      {
        status: "valid",
        target: { kind: "native", harness: "arc" },
      },
    );

    // 4) Unallowed explicit pick is REFUSED and never silently replaced.
    writeAccountPool({
      id: "pick-pool",
      name: "Pick Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["arc", "claude"],
    });
    const refusedKey = "agent:planner:chat:44444444-4444-4444-8444-444444444444";
    setSessionProjectId(refusedKey, project.id);
    const refusedCodex = await openHarnessAgentChat(
      { cfg, sessionKey: refusedKey, readEntry: () => undefined, byPerson: true, requestedHarness: "codex" },
      { initialize: async () => {}, store },
    );
    expect(refusedCodex.kind).toBe("refused");

    // 4b) Non-agent session key with explicit requestedHarness is refused plainly (never silently ignored).
    const nonAgentRefused = await openHarnessAgentChat(
      { cfg, sessionKey: "main", readEntry: () => undefined, byPerson: true, requestedHarness: "claude" },
      { initialize: async () => {}, store },
    );
    expect(nonAgentRefused.kind).toBe("refused");
    if (nonAgentRefused.kind === "refused") {
      expect(nonAgentRefused.message).toContain("Nothing was started");
    }

    // 5) NO mid-chat move: existing native chat refuses requestedHarness="claude", and existing claude chat refuses "codex" or "arc".
    const existingNativeRefused = await openHarnessAgentChat(
      {
        cfg,
        sessionKey: "agent:planner:chat:55555555-5555-4555-8555-555555555555",
        readEntry: () => ({ sessionId: "native-1", updatedAt: 1 }),
        byPerson: true,
        requestedHarness: "claude",
      },
      { initialize: async () => {}, store },
    );
    expect(existingNativeRefused.kind).toBe("refused");
    if (existingNativeRefused.kind === "refused") {
      expect(existingNativeRefused.message).toContain("running chat cannot change");
    }

    const claudeTarget = createSessionTarget({
      sessionKey: ordChat,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(claudeTarget.ok).toBe(true);
    if (!claudeTarget.ok) {
      return;
    }
    const existingClaudeEntry: SessionEntry = {
      sessionId: "s-cl",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "run-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: claudeTarget.target,
    };
    const midChatSwitch = await openHarnessAgentChat(
      {
        cfg,
        sessionKey: ordChat,
        readEntry: () => existingClaudeEntry,
        byPerson: true,
        requestedHarness: "codex",
      },
      { initialize: async () => {}, store },
    );
    expect(midChatSwitch.kind).toBe("refused");
    if (midChatSwitch.kind === "refused") {
      expect(midChatSwitch.message).toContain("running chat cannot change");
    }
    // Same harness on existing chat is idempotent ready.
    expect(
      await openHarnessAgentChat(
        {
          cfg,
          sessionKey: ordChat,
          readEntry: () => existingClaudeEntry,
          byPerson: true,
          requestedHarness: "claude",
        },
        { initialize: async () => {}, store },
      ),
    ).toEqual({ kind: "ready" });
  });

  it("supports runOn on teammate start, refuses runOn on send (no mid-chat move), and never silently replaces a refused pick", async () => {
    const store = makeStore({
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3600_000 },
      "openai:sub": { type: "oauth", provider: "openai", access: "tok", expires: Date.now() + 3600_000 },
    });
    saveAuthProfileStore(store);

    const project = createProject({ name: "Teammate Pick Proj" });
    writeAccountPool({
      id: "tm-pool",
      name: "TM Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub", "openai:sub"],
      allowedHarnesses: ["arc", "claude", "codex"],
    });
    updateProject(project.id, { defaultPoolId: "tm-pool", allowedPools: ["tm-pool"] });

    // teammate tool refuses runOn on action=send (no mid-chat move) and refuses invalid runOn / missing agentId on start.
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config: cfg });
    const sendRes = await tool.execute("tc-1", {
      action: "send",
      sessionKey: "agent:planner:main",
      message: "switch please",
      runOn: "claude",
    });
    const sendDetails = sendRes.details as { status: string; error?: string };
    expect(sendDetails.status).toBe("error");
    expect(sendDetails.error).toContain("does not accept runOn");

    const invalidRes = await tool.execute("tc-2", {
      action: "start",
      agentId: "planner",
      title: "Test",
      message: "Run",
      runOn: "not-a-harness",
    });
    expect((invalidRes.details as { status: string; error?: string }).status).toBe("error");

    const missingAgentRes = await tool.execute("tc-3", {
      action: "start",
      title: "Test",
      message: "Run",
      runOn: "claude",
    });
    const missingDetails = missingAgentRes.details as { status: string; error?: string };
    expect(missingDetails.status).toBe("error");
    expect(missingDetails.error).toContain("agentId");

    // startHarnessTeammate honors explicit runOn="codex" on a Claude agent with no routing rule.
    const spawnedCalls: SpawnAcpParams[] = [];
    const codexStartDeps: StartHarnessDeps = {
      spawn: async (p): Promise<SpawnAcpResult> => {
        spawnedCalls.push(p);
        return { status: "accepted", childSessionKey: "agent:coder-a:acp:66666666-6666-4666-8666-666666666666" };
      },
      drives: async () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_a, _o, fn) => ({ result: await fn() }),
      arcTeams: { read: () => undefined, write: async () => true },
      startProject: {
        resolveProject: () => project.id,
        projectName: () => "Teammate Pick Proj",
        memberAgents: () => new Set(["main", "coder-a", "noshell"]),
        sessionProject: () => "default",
      },
      models: async () => ({
        agentId: "coder-a",
        harness: "codex",
        models: ["openai/gpt-5.4"],
        source: "arc",
      }),
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      store,
    };
    const startedCodex = await startHarnessTeammate(
      {
        agentId: "coder-a",
        title: "Codex run",
        message: "Do work",
        project: project.id,
        runOn: "codex",
      },
      { agentSessionKey: "agent:main:main", config: cfg },
      codexStartDeps,
    );
    expect(startedCodex).toMatchObject({ status: "accepted", harness: "codex" });
    expect(spawnedCalls.at(-1)).toMatchObject({ agentId: "coder-a", harness: "codex" });

    // Refused explicit runOn on no-shell ordinary agent -> refused, never falls back.
    const noShellStartDeps: StartHarnessDeps = {
      spawn: async () => {
        throw new Error("must not spawn");
      },
      drives: async () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_a, _o, fn) => ({ result: await fn() }),
      arcTeams: { read: () => undefined, write: async () => true },
      startProject: {
        resolveProject: () => project.id,
        projectName: () => "Teammate Pick Proj",
        memberAgents: () => new Set(["main", "noshell"]),
        sessionProject: () => "default",
      },
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      store,
    };
    const refusedNoShell = await startHarnessTeammate(
      {
        agentId: "noshell",
        title: "No shell",
        message: "Try claude",
        project: project.id,
        runOn: "claude",
      },
      { agentSessionKey: "agent:main:main", config: cfg },
      noShellStartDeps,
    );
    expect(refusedNoShell.status).toBe("error");
    expect(refusedNoShell.error).toContain("shell and file rights");

    // Explicit runOn naming the agent's own harness ("claude") under a project rule preferring [harness=codex]
    // MUST still pass harness: "claude" to spawn so acp-spawn does not re-pick codex.
    writeRoutingTable({
      rules: [
        {
          id: "proj-prefers-codex",
          when: [{ provider: "project", value: project.id }],
          use: { models: ["openai-codex/gpt-5.4[harness=codex]"] },
        },
      ],
    });
    const ownHarnessCalls: SpawnAcpParams[] = [];
    const keepClaudeDeps: StartHarnessDeps = {
      spawn: async (p): Promise<SpawnAcpResult> => {
        ownHarnessCalls.push(p);
        return { status: "accepted", childSessionKey: "agent:coder-a:acp:77777777-7777-4777-8777-777777777777" };
      },
      drives: async () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_a, _o, fn) => ({ result: await fn() }),
      arcTeams: { read: () => undefined, write: async () => true },
      startProject: {
        resolveProject: () => project.id,
        projectName: () => "Teammate Pick Proj",
        memberAgents: () => new Set(["main", "coder-a"]),
        sessionProject: () => "default",
      },
      models: async () => ({
        agentId: "coder-a",
        harness: "claude",
        models: ["anthropic/claude-opus-4-6"],
        source: "arc",
      }),
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      store,
    };
    const keptOwnClaude = await startHarnessTeammate(
      {
        agentId: "coder-a",
        title: "Keep claude",
        message: "Run on claude",
        project: project.id,
        runOn: "claude",
      },
      { agentSessionKey: "agent:main:main", config: cfg },
      keepClaudeDeps,
    );
    expect(keptOwnClaude).toMatchObject({ status: "accepted", harness: "claude" });
    expect(ownHarnessCalls.at(-1)).toMatchObject({ agentId: "coder-a", harness: "claude" });
  });

  it("ignores caller-supplied __nativeSessionTarget in team-chat tool arguments (runtime-only internal flag)", async () => {
    const plannerStorePath = resolveStorePath(cfg.session?.store, { agentId: "planner" });
    const createdKey = "agent:planner:subagent:a2a-88888888-8888-4888-8888-888888888888";
    const runtimeOverrides: Partial<TeamChatRuntimeDeps> = {
      resolveAgentProjectScope: () => ({ projectId: "default", agentIds: new Set(["main", "planner"]) }),
      deliverSessionInput: async (): Promise<DeliverSessionInputResult> => ({
        deliveryId: "del-1",
        status: "queued",
      }),
      applySessionHandOver: async () => ({ ok: true as const }),
      stampHelperOwnerAuthority: async () => false,
    };
    const run = createAgentChatRuntime(
      {
        agentSessionKey: "agent:main:main",
        config: cfg,
        callGateway: async <T = Record<string, unknown>>(opts: CallGatewayOptions): Promise<T> => {
          if (opts.method === "sessions.patch") {
            const key = String((opts.params as { key?: string } | undefined)?.key ?? createdKey);
            await SessionStore.upsert(plannerStorePath, key, { sessionId: "sid-forged", updatedAt: Date.now() });
          }
          return { ok: true } as T;
        },
      },
      runtimeOverrides,
    );
    const res = await run({
      action: "start",
      agentId: "planner",
      title: "Forge test",
      message: "Try to stamp native target",
      __nativeSessionTarget: true,
    });
    const details = res.details as { status?: string; sessionKey?: string; error?: string };
    expect(details.status, details.error).toBe("accepted");
    expect(details.sessionKey).toBeTruthy();
    const saved = SessionStore.get(plannerStorePath, details.sessionKey as string);
    expect(saved?.sessionTarget).toBeUndefined();

    // Passing the runtime-only internal flag (3rd argument) DOES record the native target.
    const internalRes = await run(
      {
        action: "start",
        agentId: "planner",
        title: "Runtime native target",
        message: "Stamp via internal arg",
      },
      undefined,
      { nativeSessionTarget: true, harnessChosenBy: { by: "agent-default" } },
    );
    const internalDetails = internalRes.details as { status?: string; sessionKey?: string; error?: string };
    expect(internalDetails.status, internalDetails.error).toBe("accepted");
    expect(internalDetails.sessionKey).toBeTruthy();
    const internalSaved = SessionStore.get(plannerStorePath, internalDetails.sessionKey as string);
    expect(internalSaved?.sessionTarget).toMatchObject({ kind: "native", harness: "arc" });
    expect(internalSaved?.harnessChosenBy).toEqual({ by: "agent-default" });
  });

  it("drives the teammate tool end to end to stamp a native Arc sessionTarget for a harness agent with runOn='arc'", async () => {
    const store = makeStore({
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3600_000 },
    });
    saveAuthProfileStore(store);

    const project = createProject({ name: "Native Teammate E2E" });
    writeAccountPool({
      id: "native-e2e-pool",
      name: "Native E2E Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["arc", "claude"],
    });
    updateProject(project.id, { defaultPoolId: "native-e2e-pool", allowedPools: ["native-e2e-pool"] });
    linkEntity("agent", "coder-a", project.id);

    const delivered: Array<{ sessionKey: string }> = [];
    const unused = async () => {
      throw new Error("unused");
    };
    setGatewaySessionInputRuntime({
      deliver: async (params): Promise<DeliverSessionInputResult> => {
        delivered.push({ sessionKey: params.sessionKey });
        return { deliveryId: "del-native-e2e", status: "queued" };
      },
      ensureTarget: unused,
      deliveryStatus: unused,
      cancel: unused,
    });

    const coderStorePath = resolveStorePath(cfg.session?.store, { agentId: "coder-a" });
    const tool = createTeammateTool({
      agentSessionKey: "agent:main:main",
      config: cfg,
      callGateway: async <T = Record<string, unknown>>(opts: CallGatewayOptions): Promise<T> => {
        if (opts.method === "sessions.patch") {
          const key = String((opts.params as { key?: string } | undefined)?.key ?? "");
          await SessionStore.upsert(coderStorePath, key, { sessionId: "sid-native-e2e", updatedAt: Date.now() });
        }
        return { ok: true } as T;
      },
    });

    const res = await tool.execute("tc-native-e2e", {
      action: "start",
      agentId: "coder-a",
      title: "Native Arc start",
      message: "Run this chat natively on Arc",
      project: project.id,
      runOn: "arc",
    });
    const details = res.details as { status?: string; sessionKey?: string; error?: string };
    expect(details.status, details.error).toBe("accepted");
    expect(details.sessionKey).toBeTruthy();
    expect(delivered).toEqual([{ sessionKey: details.sessionKey }]);

    const saved = SessionStore.get(coderStorePath, details.sessionKey as string);
    expect(readSessionTarget({ sessionKey: details.sessionKey as string, entry: saved })).toMatchObject({
      status: "valid",
      target: { kind: "native", harness: "arc" },
    });

    // Rules whose first harness the pool doesn't allow: the start lands on Arc, for either kind of agent, and says so.
    writeAccountPool({
      id: "native-e2e-pool",
      name: "Native E2E Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["arc"],
    });
    linkEntity("agent", "planner", project.id);
    const model = "anthropic/claude-opus-4-6";
    writeRoutingTable({
      rules: [
        {
          id: "rule-passed-over",
          when: [{ provider: "project", value: project.id }],
          use: { models: [`${model}[harness=claude]`, `${model}[harness=arc]`] },
        },
      ],
    });
    flushRouterCaches();
    for (const agentId of ["coder-a", "planner"]) {
      const started = await tool.execute(`tc-passed-over-${agentId}`, {
        action: "start",
        agentId,
        title: "Lands on Arc",
        message: "Run where the rule says",
        project: project.id,
      });
      const answer = JSON.parse((started.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(answer.status, `${agentId} ${JSON.stringify(answer)}`).toBe("accepted");
      expect(answer.warning, agentId).toMatch(
        /^The new chat runs on Arc: Account pool "Native E2E Pool" does not allow Claude Code .* To run on Claude Code in a new chat, change the pool's allowed harnesses/,
      );
    }

    // Forged caller args without the runtime-only internal flag still fail closed on a harness agent.
    const rawRun = createAgentChatRuntime({
      agentSessionKey: "agent:main:main",
      config: cfg,
      callGateway: async <T = Record<string, unknown>>(): Promise<T> => ({ ok: true }) as T,
    });
    const forged = await rawRun({
      action: "start",
      agentId: "coder-a",
      title: "Forged native start",
      message: "Should be refused",
      project: project.id,
      __nativeSessionTarget: true,
    });
    expect((forged.details as { status?: string }).status).toBe("error");

    // A read-only harness agent is refused on teammate runOn: "arc" without creating a chat or delivering a turn.
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), readOnly: true });
    delivered.length = 0;
    const roRes = await tool.execute("tc-ro-arc", {
      action: "start",
      agentId: "coder-a",
      title: "Read-only Arc start",
      message: "Try on Arc",
      project: project.id,
      runOn: "arc",
    });
    const roDetails = roRes.details as { status?: string; sessionKey?: string; error?: string };
    expect(roDetails.status).toBe("error");
    expect(roDetails.sessionKey).toBeUndefined();
    expect(roDetails.error).toContain("change nothing");
    expect(roDetails.error).toContain("Claude Code");
    expect(roDetails.error).toContain("Its folder");
    expect(delivered).toEqual([]);
  });
});
