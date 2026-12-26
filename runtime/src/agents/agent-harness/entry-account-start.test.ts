import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import openaiCodexPlugin from "../../../extensions/openai-codex/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import * as acpSessionManager from "../../acp/control-plane/manager.js";
import { clearRuntimeConfigSnapshot, type PlayerOneConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import * as gatewayCall from "../../gateway/call.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { spawnAcpDirect } from "../acp-spawn.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { type StartHarnessDeps, startHarnessTeammate } from "../team-chat/start-harness.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { openHarnessAgentChat } from "./open-chat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

/**
 * A routing entry that names an account and moves an agent to another harness starts nothing there, whoever asks for
 * the start: a person's new chat, a helper, a teammate start, or one from a scheduled job's turn. Each is told which
 * entry it is. The entries come from the saved routing table and the accounts from the saved store, as in a real start.
 */

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, openaiCodexPlugin]);

const ACCOUNT_ENTRY = "openai-codex/gpt-5.3-codex@openai-codex:plan[harness=codex]";
const PLAIN_ENTRY = "openai-codex/gpt-5.3-codex[harness=codex]";
/** The router takes an entry that names its model without a provider too. */
const BARE_ENTRY = "gpt-5.3-codex@openai-codex:plan[harness=codex]";
/** A harness agent on Claude Code, and an ordinary agent with shell and file rights. */
const HARNESS_AGENT = "coder-a";
const ORDINARY_AGENT = "planner";
const HARNESS_CHAT = "agent:coder-a:acp:11111111-1111-4111-8111-111111111111";
const ORDINARY_CHAT = "agent:planner:chat:22222222-2222-4222-8222-222222222222";
/** A chat of the harness agent that would run on Arc. */
const HARNESS_AGENT_ARC_CHAT = "agent:coder-a:chat:33333333-3333-4333-8333-333333333333";
const STARTER = "agent:main:main";

const ENV_KEYS = ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"] as const;
const savedEnv = new Map<string, string | undefined>();
let scratch = "";
let cfg: PlayerOneConfig = {};

function makeStore(): AuthProfileStore {
  const plan = (provider: string) => ({
    type: "oauth" as const,
    provider,
    access: "tok",
    refresh: "ref",
    expires: Date.now() + 3_600_000,
  });
  return {
    version: 1,
    profiles: { "anthropic:plan": plan("anthropic"), "openai-codex:plan": plan("openai-codex") },
    usageStats: {},
    accountPlace: { "anthropic:plan": "routable", "openai-codex:plan": "routable" },
  };
}

/** Both agents share a pool that holds the named account; their rule lists these entries in order. */
function routeBothAgents(models: string[]): void {
  writeAccountPool({
    id: "work",
    name: "Work",
    isDefault: false,
    accountOrder: ["anthropic:plan", "openai-codex:plan"],
    strategy: { kind: "inherit" },
  });
  for (const agentId of [HARNESS_AGENT, ORDINARY_AGENT]) {
    writeAgentPool(agentId, "work");
  }
  writeRoutingTable({
    rules: [HARNESS_AGENT, ORDINARY_AGENT].map((agentId) => ({
      id: `rule-${agentId}`,
      when: [{ provider: "agent", value: agentId }],
      use: { models },
    })),
  });
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  closeRoutingStore();
  closePlayerOneDb();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "arc-entry-account-start-"));
  const stateDir = path.join(scratch, "state");
  const workspace = path.join(stateDir, "workspaces", ORDINARY_AGENT);
  fs.mkdirSync(workspace, { recursive: true });
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  const configPath = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  flushRouterCaches();
  cfg = {
    acp: { enabled: true },
    session: { store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: {
      list: [{ id: "main" }, { id: ORDINARY_AGENT, workspace, tools: { profile: "coding" } }, { id: HARNESS_AGENT }],
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  setRuntimeConfigSnapshot(cfg);
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  saveAuthProfileStore(makeStore());
  await setAgentHarness(defaultAgentHarnessRow(HARNESS_AGENT, "claude"));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

const BOTH_AGENTS = [
  { kind: "a harness agent", agentId: HARNESS_AGENT, chat: HARNESS_CHAT },
  { kind: "an ordinary agent", agentId: ORDINARY_AGENT, chat: ORDINARY_CHAT },
];

/** The refusal names the entry, without the account's id, and both ways out of it. */
function expectNamesTheEntry(text: string | undefined, agentId: string): void {
  expect(text).toContain(`The routing entry ${PLAIN_ENTRY} moves ${agentId} to Codex and names an account`);
  expect(text).not.toContain("openai-codex:plan");
  expect(text).toContain(`Take the account out of the entry, or keep ${agentId} on Arc`);
}

describe("a new chat routed by an entry that names an account on another harness", () => {
  function open(sessionKey: string, entry?: SessionEntry, byPerson = true) {
    const initialize = vi.fn(async () => {});
    const opening = openHarnessAgentChat(
      { cfg, sessionKey, readEntry: () => entry, byPerson },
      { initialize, stampOperatorOrigin: async () => {}, store: makeStore() },
    );
    return { initialize, opening };
  }

  it.each(BOTH_AGENTS)("is refused for $kind, and the entry after it is not tried", async ({ agentId, chat }) => {
    routeBothAgents([ACCOUNT_ENTRY, PLAIN_ENTRY]);
    const { initialize, opening } = open(chat);
    const opened = await opening;
    expect(opened.kind).toBe("refused");
    expectNamesTheEntry(opened.kind === "refused" ? opened.message : undefined, agentId);
    expect(initialize).not.toHaveBeenCalled();
  });

  it.each(BOTH_AGENTS)("is refused for $kind when the entry names its model without a provider", async ({ chat }) => {
    routeBothAgents([BARE_ENTRY, PLAIN_ENTRY]);
    const { initialize, opening } = open(chat);
    expect(await opening).toMatchObject({
      kind: "refused",
      message: expect.stringContaining("The routing entry gpt-5.3-codex[harness=codex] moves"),
    });
    expect(initialize).not.toHaveBeenCalled();
  });

  it.each(BOTH_AGENTS)("starts for $kind once the account is out of the entry", async ({ chat }) => {
    routeBothAgents([PLAIN_ENTRY]);
    const { initialize, opening } = open(chat);
    expect(await opening).toMatchObject({ kind: "opened" });
    expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: chat, agent: "codex" }));
  });

  it("tells the person in a harness agent's chat on Arc which entry ended the start", async () => {
    const onArc = "anthropic/claude-opus-4-6[harness=arc]";
    cfg = { ...cfg, acp: { enabled: true, allowedAgents: ["claude", "codex"] } };
    routeBothAgents(["anthropic/claude-opus-4-6@anthropic:plan[harness=kimi]", onArc]);
    const refused = await open(HARNESS_AGENT_ARC_CHAT).opening;
    expect(refused).toMatchObject({
      kind: "refused",
      message: expect.stringMatching(
        /^ACP agent "kimi" is not allowed by policy\. The routing entry .* names an account, so no later entry was tried/,
      ),
      diagnostics: [{ harness: "kimi", code: "acp_harness_not_allowed" }],
    });
    expect(refused).toMatchObject({ message: expect.not.stringContaining("anthropic:plan") });

    routeBothAgents([ACCOUNT_ENTRY, onArc]);
    const moved = await open(HARNESS_AGENT_ARC_CHAT).opening;
    expectNamesTheEntry(moved.kind === "refused" ? moved.message : undefined, HARNESS_AGENT);

    routeBothAgents(["anthropic/claude-opus-4-6[harness=kimi]", onArc]);
    expect(await open(HARNESS_AGENT_ARC_CHAT).opening).toEqual({ kind: "opened" });
  });

  it("names the agent's paired computer in that refusal to the operator only", async () => {
    await changeMachine("box-alpha", () => ({
      write: {
        kind: "sidekick",
        name: "box-alpha",
        nodeId: "node-box-alpha-0001",
        setup: [],
        notes: "",
        provenance: { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 },
      },
      result: undefined,
    }));
    await setAgentHarness({
      ...defaultAgentHarnessRow(HARNESS_AGENT, "claude"),
      machine: "box-alpha",
      reach: "computer",
    });
    routeBothAgents([
      "anthropic/claude-opus-4-6@anthropic:plan[harness=kimi]",
      "anthropic/claude-opus-4-6[harness=arc]",
    ]);
    const refusedFor = async (byPerson: boolean) => {
      const refused = await open(HARNESS_AGENT_ARC_CHAT, undefined, byPerson).opening;
      expect(refused).toMatchObject({
        kind: "refused",
        diagnostics: [{ harness: "kimi", code: "harness_sidekick_session_isolation_unsupported" }],
      });
      return JSON.stringify(refused);
    };
    expect(await refusedFor(true)).toContain("cannot run on it on box-alpha.");
    const hidden = await refusedFor(false);
    expect(hidden).toContain("cannot run on it on that computer.");
    expect(hidden).not.toContain("box-alpha");
  });

  it("leaves a chat that is already running as it is", async () => {
    routeBothAgents([ACCOUNT_ENTRY]);
    const running = { sessionId: "s", updatedAt: 1, acp: { agent: "claude" } } as SessionEntry;
    const { initialize, opening } = open(HARNESS_CHAT, running);
    expect(await opening).toEqual({ kind: "ready" });
    expect(initialize).not.toHaveBeenCalled();
  });
});

describe("a helper routed by an entry that names an account on another harness", () => {
  it.each(BOTH_AGENTS)("is refused to the agent that starts $kind, before any session exists", async ({ agentId }) => {
    routeBothAgents([ACCOUNT_ENTRY]);
    const callGateway = vi.spyOn(gatewayCall, "callGateway").mockRejectedValue(new Error("must not be called"));
    const sessionManager = vi.spyOn(acpSessionManager, "getAcpSessionManager");
    const answer = await spawnAcpDirect({ task: "Do the parser", agentId }, { agentSessionKey: STARTER });
    expect(answer.status).toBe("error");
    expectNamesTheEntry(answer.error, agentId);
    expect(callGateway).not.toHaveBeenCalled();
    expect(sessionManager).not.toHaveBeenCalled();
  });
});

describe("a teammate start routed by an entry that names an account on another harness", () => {
  function teammateDeps() {
    const spawn = vi.fn<StartHarnessDeps["spawn"]>(async () => {
      throw new Error("must not spawn");
    });
    const deps: StartHarnessDeps = {
      spawn,
      drives: () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_input, _options, start) => ({ result: await start() }),
      arcTeams: { read: () => undefined, write: async () => true },
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      scheduled: {
        readJob: async () => undefined,
        makerIsOwnAgent: () => true,
        isSessionSandboxed: async () => false,
      },
      store: makeStore(),
    };
    return { deps, spawn };
  }
  const start = (agentId: string) => ({ action: "start", agentId, title: "Parser", message: "Do the parser." });

  it.each(BOTH_AGENTS)("is refused to the agent that starts $kind, and spawns nothing", async ({ agentId }) => {
    routeBothAgents([ACCOUNT_ENTRY]);
    const { deps, spawn } = teammateDeps();
    const answer = await startHarnessTeammate(start(agentId), { agentSessionKey: STARTER, config: cfg }, deps);
    expect(answer.status).toBe("error");
    expectNamesTheEntry(answer.error, agentId);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(BOTH_AGENTS)("is refused to a scheduled job's turn that starts $kind", async ({ agentId }) => {
    routeBothAgents([ACCOUNT_ENTRY]);
    const { deps, spawn } = teammateDeps();
    const answer = await startHarnessTeammate(
      start(agentId),
      {
        agentSessionKey: STARTER,
        config: cfg,
        operatorDeviceTurn: {
          sessionKey: STARTER,
          origin: {
            origin: "operator",
            passedOn: false,
            scheduledJobs: ["job-1"],
            scheduledJobMakers: { "job-1": { makerSessionKey: STARTER, timer: true } },
          },
        },
      },
      deps,
    );
    expect(answer.status).toBe("error");
    expectNamesTheEntry(answer.error, agentId);
    expect(spawn).not.toHaveBeenCalled();
  });
});
