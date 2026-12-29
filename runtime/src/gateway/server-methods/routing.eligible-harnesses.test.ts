import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import {
  eligibleHarnessesForEntry,
  resolveSessionStartTarget,
} from "../../agents/agent-harness/session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { routingHandlers } from "./routing.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

let scratch = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;

const PLAN_ANTHROPIC: AuthProfileStore["profiles"][string] = {
  type: "oauth",
  provider: "anthropic",
  access: "tok-a",
  refresh: "ref-a",
  expires: Date.now() + 3_600_000,
};

const PLAN_CODEX: AuthProfileStore["profiles"][string] = {
  type: "oauth",
  provider: "openai-codex",
  access: "tok-c",
  refresh: "ref-c",
  expires: Date.now() + 3_600_000,
};

async function addSidekickMachine(name: string, nodeId: string): Promise<void> {
  await changeMachine(name, () => ({
    write: {
      kind: "sidekick",
      name,
      nodeId,
      setup: [],
      notes: "",
      provenance: { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 },
    },
    result: undefined,
  }));
}

function callHandler(
  params: Record<string, unknown>,
  client: GatewayRequestHandlerOptions["client"],
): Promise<{ ok: boolean; payload?: unknown; error?: unknown }> {
  return new Promise((resolve) => {
    const handler = routingHandlers["routing.eligibleHarnesses"];
    if (!handler) {
      resolve({ ok: false, error: { code: "MISSING_HANDLER" } });
      return;
    }
    void handler({
      req: { type: "req", id: "1", method: "routing.eligibleHarnesses", params },
      params,
      client,
      isWebchatConnect: () => false,
      respond: (ok: boolean, payload?: unknown, error?: unknown) => resolve({ ok, payload, error }),
      context: {} as GatewayRequestHandlerOptions["context"],
    });
  });
}

const operatorClient = {
  connect: {
    client: { id: "player-one-control-ui", version: "1.0.0", platform: "web", mode: "ui" },
    role: "operator",
    scopes: ["operator.read"],
  },
} as unknown as GatewayRequestHandlerOptions["client"];

const softwareClient = {
  connect: {
    client: { id: "player-one-control-ui", version: "1.0.0", platform: "web", mode: "ui" },
    role: "operator",
    scopes: ["operator.read"],
  },
  internal: { platformCaller: { actor: { kind: "app", id: "app-1" } } },
} as unknown as GatewayRequestHandlerOptions["client"];

const loopbackToolClient = {
  connect: {
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      displayName: "agent",
      version: "1.0.0",
      platform: "node",
      mode: GATEWAY_CLIENT_MODES.BACKEND,
    },
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
  },
} as unknown as GatewayRequestHandlerOptions["client"];

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "routing-eligible-harnesses-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(scratch, "state", "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "state", "routing.db"));
  flushRouterCaches();
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("routing.eligibleHarnesses", () => {
  it("refuses non-operator and software callers, and allows an operator connection", async () => {
    const noClient = await callHandler({}, null);
    expect(noClient.ok).toBe(false);
    const software = await callHandler({}, softwareClient);
    expect(software.ok).toBe(false);
    const ok = await callHandler({}, operatorClient);
    expect(ok.ok).toBe(true);
    expect(ok.payload).toMatchObject({ harnesses: expect.any(Array) });
  });

  it("allows internal loopback tool callers only for a held owner inside turn and refuses everyone else", async () => {
    const ownerSession = "agent:main:aa:owner-chat";
    const ownerRun = "run-owner-inside";
    holdRunTurnOrigin(ownerRun, { origin: "operator", passedOn: false }, ownerSession, undefined, {
      senderIsOwner: true,
    });

    const allowed = await callHandler({ requestedFrom: ownerSession, requestedRunId: ownerRun }, loopbackToolClient);
    expect(allowed.ok).toBe(true);
    expect(allowed.payload).toMatchObject({ harnesses: expect.any(Array) });

    // Missing run/session fails closed.
    expect((await callHandler({}, loopbackToolClient)).ok).toBe(false);
    expect((await callHandler({ requestedFrom: ownerSession }, loopbackToolClient)).ok).toBe(false);

    // Mismatched session fails closed.
    expect(
      (await callHandler({ requestedFrom: "agent:main:aa:other", requestedRunId: ownerRun }, loopbackToolClient)).ok,
    ).toBe(false);

    // Non-owner inside turn fails closed.
    const nonOwnerRun = "run-non-owner-inside";
    holdRunTurnOrigin(nonOwnerRun, { origin: "operator", passedOn: false }, ownerSession, undefined, {
      senderIsOwner: false,
    });
    expect(
      (await callHandler({ requestedFrom: ownerSession, requestedRunId: nonOwnerRun }, loopbackToolClient)).ok,
    ).toBe(false);

    // Outside turn fails closed even with senderIsOwner: true.
    const outsideCases: Array<readonly [string, Parameters<typeof holdRunTurnOrigin>[1], string]> = [
      ["contact", { origin: "contact", passedOn: false }, ownerSession],
      ["phone", { origin: "phone", passedOn: false }, ownerSession],
      ["passed-on-unstamped", { passedOn: true }, ownerSession],
      ["passed-on-outside", { origin: "contact", passedOn: true }, ownerSession],
      ["harness", { origin: "operator", passedOn: false }, "agent:main:acp:harness-1"],
    ];
    for (const [label, origin, sessionKey] of outsideCases) {
      const runId = `run-outside-${label}`;
      holdRunTurnOrigin(runId, origin, sessionKey, undefined, { senderIsOwner: true });
      const res = await callHandler({ requestedFrom: sessionKey, requestedRunId: runId }, loopbackToolClient);
      expect(res.ok, `expected refusal for ${label}`).toBe(false);
    }
  });

  it("names a computer to the operator, and not to an agent asking on an owner's turn", async () => {
    await addSidekickMachine("dev-box", "node-dev-box-9999");
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-a", "claude"),
      machine: "dev-box",
      reach: "computer",
    });
    writeAccountPool({
      id: "named-pool",
      name: "Named Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "kimi"],
    });
    const project = createProject({ name: "Named", defaultPoolId: "named-pool" });
    const ownerSession = "agent:main:aa:owner-chat";
    const ownerRun = "run-owner-names";
    holdRunTurnOrigin(ownerRun, { origin: "operator", passedOn: false }, ownerSession, undefined, {
      senderIsOwner: true,
    });
    const asked = { agentId: "coder-a", projectId: project.id };
    const kimiFor = async (extra: Record<string, unknown>, client: GatewayRequestHandlerOptions["client"]) => {
      const res = await callHandler({ ...asked, ...extra }, client);
      expect(res.ok).toBe(true);
      const { harnesses } = res.payload as { harnesses: Array<{ harness: string; code?: string; reason?: string }> };
      return harnesses.find((row) => row.harness === "kimi");
    };

    const code = "harness_sidekick_session_isolation_unsupported";
    expect(await kimiFor({}, operatorClient)).toMatchObject({ code, reason: expect.stringContaining("dev-box") });
    const toAgent = await kimiFor({ requestedFrom: ownerSession, requestedRunId: ownerRun }, loopbackToolClient);
    expect(toAgent).toMatchObject({ code, reason: expect.stringContaining("that computer") });
    expect(toAgent?.reason).not.toContain("dev-box");
  });

  it("calls the model by its name to the operator, and by its ref to an agent asking on an owner's turn", async () => {
    await addSidekickMachine("dev-box", "node-dev-box-9999");
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-a", "antigravity"),
      machine: "dev-box",
      reach: "computer",
    });
    const ownerSession = "agent:main:aa:owner-chat";
    const ownerRun = "run-owner-model-name";
    holdRunTurnOrigin(ownerRun, { origin: "operator", passedOn: false }, ownerSession, undefined, {
      senderIsOwner: true,
    });
    const reasonFor = async (
      harness: string,
      entry: string,
      client: GatewayRequestHandlerOptions["client"] = operatorClient,
      extra: Record<string, unknown> = {},
    ) => {
      const res = await callHandler({ agentId: "coder-a", entry, ...extra }, client);
      expect(res.ok).toBe(true);
      const answer = res.payload as { model?: string; harnesses: Array<{ harness: string; reason?: string }> };
      // The answer's own field stays the ref: the page matches its rows by it.
      expect(answer.model).toBe(entry);
      return answer.harnesses.find((row) => row.harness === harness)?.reason;
    };

    const catalogued = "anthropic/claude-opus-5-6";
    expect(await reasonFor("antigravity", catalogued)).toBe(
      "Antigravity CLI runs only the models on its own list, and Claude Opus 5.6 is not on it.",
    );
    expect(
      await reasonFor("antigravity", catalogued, loopbackToolClient, {
        requestedFrom: ownerSession,
        requestedRunId: ownerRun,
      }),
    ).toBe(`Antigravity CLI runs only the models on its own list, and ${catalogued} is not on it.`);
    // A harness's own model goes by the harness's name for it, and one nobody has a name for by its ref.
    expect(await reasonFor("claude", "antigravity/gemini-4-neon")).toBe("Gemini 4 Neon runs only in Antigravity CLI.");
    expect(await reasonFor("arc", "antigravity/gemini-4-neon")).toBe("Gemini 4 Neon runs only in Antigravity CLI.");
    expect(
      await reasonFor("claude", "antigravity/gemini-4-neon", loopbackToolClient, {
        requestedFrom: ownerSession,
        requestedRunId: ownerRun,
      }),
    ).toBe("antigravity/gemini-4-neon runs only in Antigravity CLI.");
    // The routing rule editor (no agentId) gets the same sentence without "Nothing was started."
    const ruleRes = await callHandler({ entry: "antigravity/gemini-4-neon" }, operatorClient);
    expect(ruleRes.ok).toBe(true);
    const ruleHarnesses = (ruleRes.payload as { harnesses: Array<{ harness: string; reason?: string }> }).harnesses;
    expect(ruleHarnesses.find((row) => row.harness === "claude")?.reason).toBe(
      "Gemini 4 Neon runs only in Antigravity CLI.",
    );
    expect(ruleHarnesses.find((row) => row.harness === "arc")?.reason).toBe(
      "Gemini 4 Neon runs only in Antigravity CLI.",
    );
    expect(await reasonFor("antigravity", "acme/widget-9")).toContain("and acme/widget-9 is not on it.");
  });

  it("settles the pool by the pool rule, supports optional entry, and returns the exact start refusal sentences", async () => {
    await addSidekickMachine("dev-box", "node-dev-box-9999");
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-a", "claude"),
      machine: "dev-box",
      reach: "folder",
    });
    const proj = createProject({ name: "Alpha" });
    writeAccountPool({
      id: "alpha-pool",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "codex"],
    });
    writeAgentPool("coder-a", "alpha-pool");
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX },
    };

    // Omitting entry skips model/account checks and still enforces pool + agent guards and settles pool.
    const noEntry = eligibleHarnessesForEntry(
      { cfg: {}, agentId: "coder-a", projectId: proj.id, store },
      { familyHarnessesOf: () => [] },
    );
    expect(noEntry.pool).toEqual({ id: "alpha-pool", name: "Alpha Pool" });
    expect(noEntry.entry).toBeUndefined();
    expect(noEntry.harnesses.find((h) => h.harness === "claude")?.eligible).toBe(true);
    expect(noEntry.harnesses.find((h) => h.harness === "codex")?.eligible).toBe(true);
    const kimiNoEntry = noEntry.harnesses.find((h) => h.harness === "kimi");
    expect(kimiNoEntry?.eligible).toBe(false);
    expect(kimiNoEntry?.code).toBe("pool_harness_not_allowed");

    // The reason is the start's own, by the harnesses' names. Only its ending differs: nothing is being started here, so
    // it says how to lift the refusal instead.
    const startRefusal = await resolveSessionStartTarget(
      { agentId: "coder-a", cfg: {}, requestedHarness: "kimi", poolScope: { projectId: proj.id }, store },
      { familyHarnessesOf: () => [] },
    );
    expect(startRefusal.kind).toBe("refused");
    if (startRefusal.kind === "refused") {
      const why = 'Account pool "Alpha Pool" does not allow Kimi Code (it allows Claude Code and Codex).';
      expect(startRefusal.error).toBe(`${why} Nothing was started.`);
      expect(kimiNoEntry?.reason).toBe(`${why} Update the pool's Allowed harnesses setting or choose another pool.`);
    }

    // With an entry naming a model only served by openai-codex, pool accounts + model check apply.
    const onlyClaudeStore: AuthProfileStore = { version: 1, profiles: { "anthropic:plan": PLAN_ANTHROPIC } };
    const withEntry = eligibleHarnessesForEntry(
      { cfg: {}, agentId: "coder-a", projectId: proj.id, entry: "openai-codex/gpt-5.4[high]", store: onlyClaudeStore },
      { familyHarnessesOf: () => [] },
    );
    expect(withEntry.model).toBe("openai-codex/gpt-5.4");
    expect(withEntry.harnesses.find((h) => h.harness === "codex")?.eligible).toBe(false);
    expect(withEntry.harnesses.find((h) => h.harness === "codex")?.code).toBe("pool_no_usable_account");

    // Ordinary agent settles project pool, allows arc, and refuses external harnesses with the same sentence.
    writeAccountPool({
      id: "ord-pool",
      name: "Ordinary Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["arc", "claude"],
    });
    const ordProj = createProject({ name: "Ord Proj", defaultPoolId: "ord-pool" });
    const ord = eligibleHarnessesForEntry(
      { cfg: {}, agentId: "scout", projectId: ordProj.id, store },
      { familyHarnessesOf: () => [] },
    );
    expect(ord.pool).toEqual({ id: "ord-pool", name: "Ordinary Pool" });
    expect(ord.harnesses.find((h) => h.harness === "arc")?.eligible).toBe(true);
    const ordClaude = ord.harnesses.find((h) => h.harness === "claude");
    expect(ordClaude?.eligible).toBe(false);
    expect(ordClaude?.code).toBe("ordinary_agent_not_local");
  });
});
