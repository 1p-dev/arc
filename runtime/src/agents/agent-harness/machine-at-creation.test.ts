import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import { loadConfig } from "../../config/config.js";
import { clearConfigCache, clearConfigSnapshotCache } from "../../config/io.js";
import { routingProfilesHandlers } from "../../gateway/server-methods/routing-profiles.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { recordChosenAgentProfile } from "../agent-profiles/store.js";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";
import { createAgentFromSpec } from "../forge/create-agent-from-spec.js";
import { createAgentCreateTool } from "../registry/create.js";
import { buildAgentManagementHandlers } from "../registry/management-rpc.js";
import {
  closeRoutingStore,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import { createAgentForgeTool } from "../tools/agent-forge-tool.js";
import { createHarnessAgentUpdateTool } from "../tools/harness-agent-update-tool.js";
import { resolveOperatorDeviceDenial } from "../tools/policy/operator-devices.js";
import { loadToolConfigCache } from "../tools/registry/agent-tool-config.js";
import { runRoutingProfileAction } from "../tools/routing-profiles.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { parseHarnessBlock } from "./creation.js";
import { applyHarnessReachRequest } from "./reach-request.js";
import { registerHarnessAgentRpcs } from "./rpc.js";
import { checkRegisteredSeed, settleSeededHarnessAgent } from "./seed.js";
import { SEEDED_HARNESS_AGENTS } from "./seeded.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "./store.js";
import { defaultHarnessUpdateDeps } from "./update-deps.js";

/**
 * Real-store integration tests for requiring a paired computer when creating or updating
 * an agent on a machine-signed-in harness (Antigravity CLI).
 */

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;
const PROVENANCE = { createdBy: "test", createdAt: 1, updatedBy: "test", updatedAt: 1 };
const MAIN_SESSION = "agent:main:main";
const OPERATOR_RUN = "run-operator-inside";

let scratch = "";
const savedEnv = new Map<string, string | undefined>();
let releaseOrigin: (() => void) | undefined;

async function addSidekickMachine(name: string, nodeId = `node-${name}`) {
  await changeMachine(name, () => ({
    write: {
      name,
      kind: "sidekick",
      nodeId,
      setup: [],
      notes: "",
      provenance: PROVENANCE,
    },
    result: undefined,
  }));
}

async function addSshMachine(name: string) {
  await changeMachine(name, () => ({
    write: {
      name,
      kind: "ssh",
      address: { host: `${name}.example.com`, port: 22, user: "deploy", keyRef: "vault:item-1" },
      setup: [],
      notes: "",
      provenance: PROVENANCE,
    },
    result: undefined,
  }));
}

function parseToolJson(result: { content?: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

async function callHarnessRpc(
  method: string,
  params: unknown,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  const handlers = new Map<
    string,
    (call: {
      params?: unknown;
      client?: GatewayClient | null;
      respond: (ok: boolean, payload?: unknown) => void;
    }) => Promise<void> | void
  >();
  registerHarnessAgentRpcs({ registerGatewayMethod: (name, handler) => handlers.set(name, handler) });
  let answer: { ok: boolean; payload: Record<string, unknown> } | undefined;
  await handlers.get(method)?.({
    params,
    client: {
      connect: { role: "operator", scopes: ["operator.admin", "operator.write"], client: { id: "player-one-ui" } },
    } as unknown as GatewayClient,
    respond: (ok, payload) => {
      answer = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  });
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

async function callManagementRpc(
  method: string,
  params: unknown,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  const handlers = buildAgentManagementHandlers({
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    createAgentFromSpec: (spec, ctx) =>
      createAgentFromSpec(spec, {
        ...ctx,
        refreshSkillIndex: async () => {},
      }),
  });
  let answer: { ok: boolean; payload: Record<string, unknown> } | undefined;
  await handlers[method]?.({
    params,
    respond: (ok: boolean, payload?: unknown) => {
      answer = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  } as never);
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

function assertNoAgentWritten(agentId: string) {
  clearConfigCache();
  clearConfigSnapshotCache();
  const cfg = loadConfig();
  expect((cfg.agents?.list ?? []).some((entry) => entry.id === agentId)).toBe(false);
  expect(getAgentHarness(agentId)).toBeUndefined();
  expect(fs.existsSync(playerOneWorkspaceDir(agentId))).toBe(false);
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-computer-at-creation-"));
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  const stateDir = path.join(scratch, "state");
  const homeDir = path.join(scratch, "home");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_HOME = homeDir;
  fs.writeFileSync(
    path.join(stateDir, "1p.json"),
    `${JSON.stringify({
      agents: {
        list: [{ id: "main" }, { id: "visitor-bot", sandbox: { mode: "all" } }],
      },
    })}\n`,
  );
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setOrchestrationDbPathForTests(":memory:");
  closePlayerOneDb();
  closeRoutingStore();
  clearConfigCache();
  clearConfigSnapshotCache();
  loadToolConfigCache();
  clearConfirmTokensForTest();
  resetRunTurnOriginsForTest();
  releaseOrigin = holdRunTurnOrigin(OPERATOR_RUN, { origin: "operator", passedOn: false }, MAIN_SESSION);
});

afterEach(() => {
  releaseOrigin?.();
  releaseOrigin = undefined;
  resetRunTurnOriginsForTest();
  clearConfirmTokensForTest();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  clearConfigCache();
  clearConfigSnapshotCache();
  loadToolConfigCache();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("refusal sentence across paired-computer counts", () => {
  it("names none paired when the machines list is read and has no paired computers (ignoring ssh/local)", async () => {
    await addSshMachine("web-01");
    const tool = createAgentCreateTool({ sessionKey: MAIN_SESSION, runId: OPERATOR_RUN });
    const res = parseToolJson(
      await tool.execute("c1", { agentId: "agy-none", name: "Agy", domain: "code", harness: { name: "antigravity" } }),
    );
    expect(res).toEqual({
      error: "harness_machine_required",
      message:
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, and no computer is paired yet. Pair one through Sidekick and add it to the machines list, then choose it. Nothing was created.",
    });
    assertNoAgentWritten("agy-none");
  });

  it("refuses and names the single paired computer without guessing or reading defaultMachineId", async () => {
    await addSidekickMachine("runner-host", "node-build");
    writeHarnessPoolValue("antigravity", { accounts: [], defaultMachineId: "node-build" });
    const tool = createAgentCreateTool({ sessionKey: MAIN_SESSION, runId: OPERATOR_RUN });
    const res = parseToolJson(
      await tool.execute("c2", { agentId: "agy-one", name: "Agy", domain: "code", harness: { name: "antigravity" } }),
    );
    expect(res).toEqual({
      error: "harness_machine_required",
      message:
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent: runner-host is the only one paired. Nothing was created.",
    });
    assertNoAgentWritten("agy-one");
  });

  it("lists two, three, and more than five paired computers in the exact formats", async () => {
    await addSidekickMachine("runner-host");
    await addSidekickMachine("lab-mac");
    const tool = createAgentCreateTool({ sessionKey: MAIN_SESSION, runId: OPERATOR_RUN });
    const two = parseToolJson(
      await tool.execute("c3", { agentId: "agy-two", name: "Agy", domain: "code", harness: { name: "antigravity" } }),
    );
    expect(two).toEqual({
      error: "harness_machine_required",
      message:
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent: lab-mac or runner-host. Nothing was created.",
    });

    await addSidekickMachine("studio");
    const three = parseToolJson(
      await tool.execute("c4", {
        agentId: "agy-three",
        name: "Agy",
        domain: "code",
        harness: { name: "antigravity" },
      }),
    );
    expect(three).toEqual({
      error: "harness_machine_required",
      message:
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent: lab-mac, runner-host or studio. Nothing was created.",
    });

    for (const extra of ["box-a", "box-b", "box-c", "box-d"]) {
      await addSidekickMachine(extra);
    }
    const seven = parseToolJson(
      await tool.execute("c5", {
        agentId: "agy-seven",
        name: "Agy",
        domain: "code",
        harness: { name: "antigravity" },
      }),
    );
    expect(seven).toEqual({
      error: "harness_machine_required",
      message:
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent: box-a, box-b, box-c, box-d, lab-mac and 2 more. Nothing was created.",
    });
  });

  it("omits names without claiming none is paired when no machine-list reader is wired or reading fails", () => {
    const noReader = parseHarnessBlock({ name: "antigravity" }, { creator: { kind: "operator" }, mcpServers: {} });
    expect(noReader).toEqual({
      ok: false,
      error: "harness_machine_required",
      message:
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent. Nothing was created.",
    });

    const failingReader = parseHarnessBlock(
      { name: "antigravity", machine: null },
      {
        creator: { kind: "operator" },
        mcpServers: {},
        current: { ...defaultAgentHarnessRow("agy-1", "antigravity"), machine: "runner-host" },
        listMachines: () => {
          throw new Error("db locked");
        },
      },
    );
    expect(failingReader).toEqual({
      ok: false,
      error: "harness_machine_required",
      message:
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent. Nothing was changed.",
    });
  });
});

describe("all four creation doors refuse before writing anything", () => {
  const expectedMessage =
    "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent: lab-mac or runner-host. Nothing was created.";

  beforeEach(async () => {
    await addSidekickMachine("runner-host");
    await addSidekickMachine("lab-mac");
  });

  it("refuses agent_create (omitted, null, empty, local) and writes no config, harness row, or folder", async () => {
    const tool = createAgentCreateTool({ sessionKey: MAIN_SESSION, runId: OPERATOR_RUN });
    for (const [id, harness] of [
      ["agy-omit", { name: "antigravity" }],
      ["agy-null", { name: "antigravity", machine: null }],
      ["agy-empty", { name: "antigravity", machine: "" }],
      ["agy-local", { name: "antigravity", machine: "local" }],
    ] as const) {
      const res = parseToolJson(
        await tool.execute(`create-${id}`, { agentId: id, name: "Agy", domain: "code", harness }),
      );
      expect(res, id).toEqual({ error: "harness_machine_required", message: expectedMessage });
      assertNoAgentWritten(id);
    }
  });

  it("refuses agent_forge with the same sentence and writes no config, harness row, or folder", async () => {
    const forge = createAgentForgeTool(MAIN_SESSION, {
      refreshSkillIndex: async () => {},
      runId: OPERATOR_RUN,
    });
    const res = parseToolJson(
      await forge.execute("forge-1", {
        id: "agy-forged",
        name: "Agy Forged",
        domain: "code",
        roleBody: "# Agy",
        harness: { name: "antigravity" },
      }),
    );
    expect(res).toMatchObject({
      created: false,
      error: "create_failed",
      detail: { error: "harness_machine_required", message: expectedMessage },
    });
    assertNoAgentWritten("agy-forged");
  });

  it("refuses agent.createFromTemplate RPC with the same sentence and writes nothing", async () => {
    const res = await callManagementRpc("agent.createFromTemplate", {
      agentId: "agy-tmpl",
      name: "Agy Template",
      domain: "code",
      harness: { name: "antigravity" },
    });
    expect(res).toEqual({
      ok: false,
      payload: { error: "harness_machine_required", message: expectedMessage },
    });
    assertNoAgentWritten("agy-tmpl");
  });

  it("refuses createAgentFromSpec (operator) with the same sentence and agent.forge.commit before writing anything", async () => {
    const outcome = await createAgentFromSpec(
      {
        id: "agy-spec",
        name: "Agy Spec",
        title: "Coder",
        domain: "code",
        description: "Coder",
        roleBody: "# Agy",
        harness: { name: "antigravity" },
      },
      {
        logger: { info: () => {}, warn: () => {} },
        refreshSkillIndex: async () => {},
        creator: { kind: "operator" },
      },
    );
    expect(outcome).toMatchObject({
      ok: false,
      error: "create_failed",
      detail: { error: "harness_machine_required", message: expectedMessage },
    });
    assertNoAgentWritten("agy-spec");

    // agent.forge.commit is WRITE-scoped and passes no operator creator, so harnessCreatorRefusal refuses before
    // parseHarnessBlock and nothing is written.
    const commitRes = await callManagementRpc("agent.forge.commit", {
      draft: {
        id: "agy-commit",
        name: "Agy Commit",
        title: "Coder",
        domain: "code",
        description: "Coder",
        roleBody: "# Agy",
        harness: { name: "antigravity" },
      },
    });
    expect(commitRes).toEqual({
      ok: false,
      payload: {
        error: "harness_creator_forbidden",
        message: "A sandboxed agent cannot make a harness agent. Nothing was created.",
      },
    });
    assertNoAgentWritten("agy-commit");
  });
});

describe("update doors: clearing computer refused, unplaced updates allowed, harness switch refused", () => {
  const expectedUpdateMessage =
    "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent: lab-mac or runner-host. Nothing was changed.";

  beforeEach(async () => {
    await addSidekickMachine("runner-host");
    await addSidekickMachine("lab-mac");
  });

  it("refuses clearing with '', 'local', and null (alone and with signInHome: null) by operator and agent with no confirm queued", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-placed", "antigravity"),
      machine: "runner-host",
      signInHome: "work-home",
    });
    const updateTool = createHarnessAgentUpdateTool({ sessionKey: MAIN_SESSION, runId: OPERATOR_RUN });
    const patches = [
      { machine: null },
      { machine: "" },
      { machine: "local" },
      { machine: null, signInHome: null },
      { machine: "", signInHome: null },
      { machine: "local", signInHome: null },
    ];

    for (const patch of patches) {
      const rpcRes = await callHarnessRpc("agent.harness.set", { agentId: "agy-placed", harness: patch });
      expect(rpcRes, `rpc ${JSON.stringify(patch)}`).toEqual({
        ok: false,
        payload: { error: "harness_machine_required", message: expectedUpdateMessage },
      });

      const toolRes = parseToolJson(await updateTool.execute("u1", { agentId: "agy-placed", harness: patch }));
      expect(toolRes, `tool ${JSON.stringify(patch)}`).toEqual({
        updated: false,
        error: "harness_machine_required",
        message: expectedUpdateMessage,
      });
      expect(toolRes.error).not.toBe("confirm_required");
    }

    expect(getAgentHarness("agy-placed")).toMatchObject({ machine: "runner-host", signInHome: "work-home" });

    // Also refused when the placed agent has no signInHome set.
    await setAgentHarness({ ...defaultAgentHarnessRow("agy-placed-plain", "antigravity"), machine: "runner-host" });
    const plainClear = await callHarnessRpc("agent.harness.set", {
      agentId: "agy-placed-plain",
      harness: { machine: null },
    });
    expect(plainClear).toEqual({
      ok: false,
      payload: { error: "harness_machine_required", message: expectedUpdateMessage },
    });
    expect(getAgentHarness("agy-placed-plain")).toMatchObject({ machine: "runner-host", signInHome: null });
  });

  it("allows unrelated updates, routing-profile assign (both doors), model change, and explicit machine: null on an existing unplaced agent", async () => {
    await setAgentHarness(defaultAgentHarnessRow("agy-legacy", "antigravity"));
    writeRoutingTable({
      lists: {
        "fast-coding": {
          label: "Fast Coding",
          models: ["anthropic/claude-sonnet-5"],
          onLimit: "fallover",
        },
      },
    });

    // 1. routing.profiles.assign RPC (operator door)
    let assignRpcAnswer: { ok: boolean; payload?: unknown } | undefined;
    await routingProfilesHandlers["routing.profiles.assign"]({
      params: { agentId: "agy-legacy", profile: "fast-coding" },
      client: { connect: { client: { id: "player-one-ui" } } },
      respond: (ok: boolean, payload?: unknown) => {
        assignRpcAnswer = { ok, payload };
      },
    } as never);
    expect(assignRpcAnswer).toMatchObject({
      ok: true,
      payload: { agentId: "agy-legacy", harness: { routingProfile: "fast-coding", machine: null } },
    });

    // 2. routing tool assign_profile (agent door)
    const assignToolRes = await runRoutingProfileAction(
      "assign_profile",
      { agentId: "agy-legacy", profile: null },
      {
        billingAhead: async () => [],
        outsideRouting: () => [],
        pinGate: { refusal: () => null, spend: () => true },
        withLock: async (fn) => await fn(),
        sessionKey: MAIN_SESSION,
        runId: OPERATOR_RUN,
      },
    );
    expect(assignToolRes).toMatchObject({
      status: "ok",
      agentId: "agy-legacy",
      harness: { routingProfile: null, machine: null },
    });

    // 3. reach request against the unplaced agent behaves identically to base: rejected as stale because it has no
    // paired computer, never failing with harness_machine_required, leaving the row untouched.
    await expect(
      applyHarnessReachRequest(
        {
          agentId: "agy-legacy",
          change: { kind: "harness-reach", from: "folder", to: "anything", machine: "runner-host" },
        },
        defaultHarnessUpdateDeps(),
      ),
    ).rejects.toThrow("Nothing was changed: agy-legacy no longer runs on runner-host.");
    expect(getAgentHarness("agy-legacy")).toMatchObject({ machine: null, reach: "folder" });

    // 4. reach change (mayChange: "anything") on an unplaced agent succeeds
    const reachRes = await callHarnessRpc("agent.harness.set", {
      agentId: "agy-legacy",
      harness: { mayChange: "anything" },
    });
    expect(reachRes).toMatchObject({
      ok: true,
      payload: { agentId: "agy-legacy", harness: { mayChange: "anything", machine: null } },
    });

    // 5. model change succeeds
    const modelRes = await callHarnessRpc("agent.harness.set", {
      agentId: "agy-legacy",
      harness: { model: "antigravity/gemini-4-neon" },
    });
    expect(modelRes).toMatchObject({
      ok: true,
      payload: { agentId: "agy-legacy", harness: { model: "antigravity/gemini-4-neon", machine: null } },
    });

    // 6. explicit machine: null (and "" / "local") is an allowed no-op
    for (const machine of [null, "", "local"]) {
      const noopRes = await callHarnessRpc("agent.harness.set", {
        agentId: "agy-legacy",
        harness: { machine },
      });
      expect(noopRes, String(machine)).toMatchObject({
        ok: true,
        payload: { agentId: "agy-legacy", changed: [], harness: { machine: null } },
      });
    }

    // 7. choosing a paired computer succeeds, and a reach request against that placed agent also succeeds
    const pinRes = await callHarnessRpc("agent.harness.set", {
      agentId: "agy-legacy",
      harness: { machine: "runner-host", mayChange: "folder" },
    });
    expect(pinRes).toMatchObject({
      ok: true,
      payload: { agentId: "agy-legacy", harness: { machine: "runner-host", mayChange: "folder" } },
    });

    await applyHarnessReachRequest(
      {
        agentId: "agy-legacy",
        change: { kind: "harness-reach", from: "folder", to: "anything", machine: "runner-host" },
      },
      defaultHarnessUpdateDeps(),
    );
    expect(getAgentHarness("agy-legacy")).toMatchObject({ machine: "runner-host", reach: "computer" });
  });

  it("refuses moving an ordinary harness agent onto antigravity without a computer (harness_fixed stays ahead)", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    const rpcRes = await callHarnessRpc("agent.harness.set", {
      agentId: "robin",
      harness: { name: "antigravity" },
    });
    expect(rpcRes).toMatchObject({
      ok: false,
      payload: {
        error: "harness_fixed",
        message: "A harness agent keeps the harness it was made on. To use another harness, make a new agent.",
      },
    });
    expect(getAgentHarness("robin")).toMatchObject({ harness: "claude", machine: null });
  });
});

describe("named computers, other harnesses, operator-device privacy, and boot/seeded agents", () => {
  beforeEach(async () => {
    await addSidekickMachine("runner-host");
    await addSidekickMachine("lab-mac");
    await addSshMachine("web-01");
  });

  it("allows creation with a named paired computer and keeps unknown_machine / harness_machine_kind sentences", async () => {
    const okRes = await callManagementRpc("agent.createFromTemplate", {
      agentId: "agy-good",
      name: "Agy Good",
      domain: "code",
      harness: { name: "antigravity", machine: "runner-host" },
    });
    expect(okRes.ok).toBe(true);
    expect(getAgentHarness("agy-good")).toMatchObject({ harness: "antigravity", machine: "runner-host" });

    const missingRes = await callManagementRpc("agent.createFromTemplate", {
      agentId: "agy-unknown",
      name: "Agy Unknown",
      domain: "code",
      harness: { name: "antigravity", machine: "gone-box" },
    });
    expect(missingRes).toEqual({
      ok: false,
      payload: {
        error: "unknown_machine",
        message:
          "There is no machine called 'gone-box' in the machines list. A harness agent runs on this installation or on a computer paired through Sidekick.",
      },
    });
    assertNoAgentWritten("agy-unknown");

    const sshRes = await callManagementRpc("agent.createFromTemplate", {
      agentId: "agy-ssh",
      name: "Agy Ssh",
      domain: "code",
      harness: { name: "antigravity", machine: "web-01" },
    });
    expect(sshRes).toEqual({
      ok: false,
      payload: {
        error: "harness_machine_kind",
        message:
          "web-01 is not a computer paired through Sidekick. A harness agent runs on this installation or on one of those.",
      },
    });
    assertNoAgentWritten("agy-ssh");
  });

  it("leaves every other creatable harness untouched with no computer", async () => {
    for (const harness of ["claude", "codex", "kimi", "opencode", "copilot"] as const) {
      const parsed = parseHarnessBlock(
        { name: harness },
        { creator: { kind: "operator" }, mcpServers: {}, listMachines: () => [] },
      );
      expect(parsed, harness).toMatchObject({ ok: true, row: { harness, machine: null } });

      await setAgentHarness({ ...defaultAgentHarnessRow(`agent-${harness}`, harness), machine: "runner-host" });
      const cleared = await callHarnessRpc("agent.harness.set", {
        agentId: `agent-${harness}`,
        harness: { machine: null },
      });
      expect(cleared, `clear ${harness}`).toMatchObject({
        ok: true,
        payload: { harness: { id: harness, machine: null } },
      });
    }
  });

  it("never leaks paired computer names to callers that the operator-device rule refuses", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("agy-placed", "antigravity"), machine: "runner-host" });
    const outsideRun = "run-outside-origin";
    const releaseOutside = holdRunTurnOrigin(outsideRun, { origin: "contact", passedOn: false }, MAIN_SESSION);
    try {
      const blockedCallers = [
        { label: "sandboxed agent", sessionKey: "agent:visitor-bot:main", runId: OPERATOR_RUN },
        { label: "outside turn origin", sessionKey: MAIN_SESSION, runId: outsideRun },
        { label: "no run origin", sessionKey: MAIN_SESSION, runId: undefined },
        { label: "group chat", sessionKey: "agent:main:telegram:group:123", runId: OPERATOR_RUN },
        { label: "harness session", sessionKey: "agent:claude:acp:session-1", runId: OPERATOR_RUN },
      ];

      for (const caller of blockedCallers) {
        // Confirm the operator-device rule itself denies this caller.
        expect(
          resolveOperatorDeviceDenial({ sessionKey: caller.sessionKey, runId: caller.runId, turnAct: true }),
          caller.label,
        ).toBeDefined();

        const createTool = createAgentCreateTool({ sessionKey: caller.sessionKey, runId: caller.runId });
        const createRes = parseToolJson(
          await createTool.execute("x1", {
            agentId: "agy-blocked",
            name: "Agy",
            domain: "code",
            harness: { name: "antigravity" },
          }),
        );
        expect(createRes, `create ${caller.label}`).toMatchObject({ error: "harness_creator_forbidden" });
        expect(String(createRes.message)).not.toContain("runner-host");
        expect(String(createRes.message)).not.toContain("lab-mac");

        const forgeTool = createAgentForgeTool(caller.sessionKey, {
          refreshSkillIndex: async () => {},
          runId: caller.runId,
        });
        const forgeRes = parseToolJson(
          await forgeTool.execute("x2", {
            id: "agy-blocked-forge",
            name: "Agy",
            domain: "code",
            roleBody: "# Agy",
            harness: { name: "antigravity" },
          }),
        );
        expect(forgeRes, `forge ${caller.label}`).toMatchObject({
          created: false,
          error: "create_failed",
          detail: { error: "harness_creator_forbidden" },
        });
        expect(JSON.stringify(forgeRes)).not.toContain("runner-host");
        expect(JSON.stringify(forgeRes)).not.toContain("lab-mac");

        const updateTool = createHarnessAgentUpdateTool({ sessionKey: caller.sessionKey, runId: caller.runId });
        const updateRes = parseToolJson(
          await updateTool.execute("x3", { agentId: "agy-placed", harness: { machine: null } }),
        );
        expect(updateRes, `update ${caller.label}`).toMatchObject({
          updated: false,
          error: "harness_creator_forbidden",
        });
        expect(String(updateRes.message)).not.toContain("runner-host");
        expect(String(updateRes.message)).not.toContain("lab-mac");
      }
    } finally {
      releaseOutside();
    }
  });

  it("leaves existing unplaced rows and seeded harness agents untouched at boot", async () => {
    await setAgentHarness(defaultAgentHarnessRow("agy-existing", "antigravity"));
    const warnings: string[] = [];
    const log = { info: () => {}, warn: (msg: string) => warnings.push(msg) };

    for (const seed of SEEDED_HARNESS_AGENTS) {
      await settleSeededHarnessAgent(seed, playerOneWorkspaceDir(seed.agentId), log);
      expect(getAgentHarness(seed.agentId)).toMatchObject({ harness: seed.harness, machine: null });
    }

    // Missing seeded row is restored on a later boot without refusing.
    await recordChosenAgentProfile({ agentId: "claude", profile: "harness" });
    expect(await checkRegisteredSeed({ agentId: "claude", harness: "claude" }, log)).toBe(true);
    expect(getAgentHarness("claude")).toMatchObject({ harness: "claude", machine: null });
    expect(getAgentHarness("agy-existing")).toMatchObject({ harness: "antigravity", machine: null });
    expect(warnings).toEqual([]);
  });
});
