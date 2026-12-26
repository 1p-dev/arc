/**
 * Changing an agent's type between worker and coding, through the Tools page's
 * own RPC and an approved permission request. The tool store, the
 * registration, prompt-config.json and 1p.db are real, in a temporary state
 * folder; a test may make one write fail.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const failing = vi.hoisted(() => ({
  override: 0,
  overrideRollback: false,
  registration: 0,
  registrationRollback: false,
  skills: 0,
  record: 0,
}));

/** Fail the next `failing[key]` calls, then behave. */
function failNext(key: "override" | "registration" | "skills" | "record"): void {
  if (failing[key] > 0) {
    failing[key] -= 1;
    throw new Error(`${key} write failed`);
  }
}

vi.mock("./registry/agent-tool-config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./registry/agent-tool-config.js")>();
  return {
    ...actual,
    setAgentToolConfig: async (...args: Parameters<typeof actual.setAgentToolConfig>) => {
      failNext("override");
      return await actual.setAgentToolConfig(...args);
    },
    deleteAgentToolConfig: async (...args: Parameters<typeof actual.deleteAgentToolConfig>) => {
      if (failing.overrideRollback) {
        failing.overrideRollback = false;
        throw new Error("override rollback failed");
      }
      failNext("override");
      return await actual.deleteAgentToolConfig(...args);
    },
  };
});

vi.mock("../../config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/mutate.js")>();
  return {
    ...actual,
    mutateConfigFile: async (...args: Parameters<typeof actual.mutateConfigFile>) => {
      if (
        failing.registrationRollback &&
        (args[1] as { label?: string } | undefined)?.label === "agent-type-put-back"
      ) {
        failing.registrationRollback = false;
        throw new Error("registration rollback failed");
      }
      failNext("registration");
      return await actual.mutateConfigFile(...args);
    },
  };
});
vi.mock("../prompt-config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../prompt-config/config.js")>();
  return {
    ...actual,
    writePromptConfig: async (...args: Parameters<typeof actual.writePromptConfig>) => {
      failNext("skills");
      await actual.writePromptConfig(...args);
    },
  };
});
vi.mock("../agent-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent-profiles/store.js")>();
  return {
    ...actual,
    recordChosenAgentProfile: async (...args: Parameters<typeof actual.recordChosenAgentProfile>) => {
      failNext("record");
      await actual.recordChosenAgentProfile(...args);
    },
  };
});

const { clearConfigSnapshotCache } = await import("../../config/io.js");
const { closePlayerOneDb } = await import("../../player-one-db/database.js");
const { defaultAgentHarnessRow, setAgentHarness } = await import("../agent-harness/store.js");
const { planProfiledCreation, profiledToolPolicy } = await import("../agent-profiles/creation.js");
const { invalidateAgentProfileFactsCache } = await import("../agent-profiles/guess.js");
const { resolveAgentProfileId } = await import("../agent-profiles/resolve.js");
const { readAgentProfileRow, recordChosenAgentProfile, recordGuessedAgentProfile } =
  await import("../agent-profiles/store.js");
const { AGENT_PROFILES } = await import("../agent-profiles/table.js");
const { workerKindForceLoadedSkills } = await import("../agent-profiles/worker-kinds.js");
const { invalidateAgentLocalResourcePrincipalCache } = await import("../policy/local-resource-principal.js");
const {
  clearPromptConfigCache,
  getDefaultConfig,
  getEffectiveSkillsConfig,
  getEffectiveToolsConfig,
  readPromptConfig,
} = await import("../prompt-config/config.js");
const { resolveTools } = await import("./policy/agent-groups.js");
const { removeToolNameFromStoredPolicy } = await import("./policy/stale-tool-name.js");
const { holdsTeammateSendInstead } = await import("./policy/teammate-tools.js");
const { getAgentToolConfig, loadToolConfigCache, setAgentToolConfig } = await import("./registry/agent-tool-config.js");
const { agentTypeRequestRefusal, applyAgentToolRequest, applyAgentTypeRequest, readAgentEntry, registerAgentToolsRpc } =
  await import("./rpc.js");
const { agentTypeChangeRefusal } = await import("../agent-profiles/change.js");

type Handler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

const AGENT = "painter";
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"] as const;
const quiet = { info: vi.fn(), warn: vi.fn() };
const saved = new Map<string, string | undefined>();
const handlers = new Map<string, Handler>();
const codingLists = planProfiledCreation({ profile: "coding", deny: [] }).toolConfig;
const workerSkills = workerKindForceLoadedSkills("general");
let directory = "";
let workspace = "";

function forgetCaches(): void {
  closePlayerOneDb();
  loadToolConfigCache();
  clearConfigSnapshotCache();
  clearPromptConfigCache();
  invalidateAgentProfileFactsCache();
  invalidateAgentLocalResourcePrincipalCache();
}

function register(id: string, entry: Record<string, unknown> = {}): void {
  const dir = path.join(directory, "agents", id);
  fs.mkdirSync(dir, { recursive: true });
  const agent = { id, workspace, tools: resolveTools("worker"), ...entry };
  fs.writeFileSync(path.join(dir, "agent.json"), `${JSON.stringify({ schemaVersion: 1, agent }, null, 2)}\n`);
  clearConfigSnapshotCache();
  invalidateAgentProfileFactsCache();
  invalidateAgentLocalResourcePrincipalCache();
}

function storeSkills(forceLoaded: string[], hinted: string[], extra: Record<string, unknown> = {}): void {
  const config = { ...getDefaultConfig("worker"), skills: { forceLoaded, hinted }, ...extra };
  fs.writeFileSync(path.join(workspace, "prompt-config.json"), `${JSON.stringify(config, null, 2)}\n`);
  clearPromptConfigCache();
}

async function call(method: string, params: Record<string, unknown>): Promise<{ ok: boolean; payload?: any }> {
  let response: { ok: boolean; payload?: any } | undefined;
  await handlers.get(method)?.({ params, respond: (ok, payload) => (response = { ok, payload }) });
  if (!response) {
    throw new Error(`${method} did not respond`);
  }
  return response;
}

const changeTo = (profile: string, extra: Record<string, unknown> = {}) =>
  call("agent.tools.set", { agentId: AGENT, profile, ...extra });

async function carried() {
  const config = await readPromptConfig(workspace);
  if (!config) {
    throw new Error("no prompt-config.json");
  }
  return {
    skills: getEffectiveSkillsConfig(config, AGENT),
    tools: getEffectiveToolsConfig(config, AGENT),
    registered: (await readAgentEntry(AGENT))?.tools,
  };
}

/** Everything a change writes, and the role text it never does. */
async function everything() {
  return {
    override: getAgentToolConfig(AGENT),
    registered: (await readAgentEntry(AGENT))?.tools,
    skills: fs.readFileSync(path.join(workspace, "prompt-config.json"), "utf8"),
    row: readAgentProfileRow(AGENT),
    role: fs.readFileSync(path.join(workspace, "ROLE.md"), "utf8"),
  };
}

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-type-"));
  workspace = path.join(directory, "workspaces", AGENT);
  fs.mkdirSync(workspace, { recursive: true });
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");
  fs.writeFileSync(path.join(workspace, "ROLE.md"), "# Painter\n\nPaints the interface.\n");
  Object.assign(failing, {
    override: 0,
    overrideRollback: false,
    registration: 0,
    registrationRollback: false,
    skills: 0,
    record: 0,
  });
  forgetCaches();
  register("main", { default: true });
  register(AGENT);
  // A forged worker: the whole worker list stored, hints of its own, no tool override, a guessed row.
  storeSkills(workerSkills, ["dev-frontend", "coding-best-practices"]);
  await recordGuessedAgentProfile({ agentId: AGENT, profile: "worker", workerKind: "general" });
  handlers.clear();
  registerAgentToolsRpc({ registerGatewayMethod: (name, handler) => handlers.set(name, handler), logger: quiet });
});

afterEach(() => {
  closePlayerOneDb();
  for (const [key, value] of saved) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  saved.clear();
  fs.rmSync(directory, { recursive: true, force: true });
  forgetCaches();
});

describe("a worker made a coding agent", () => {
  it("carries what an agent created as coding does, plus its own hint", async () => {
    const response = await changeTo("coding");

    expect(response).toMatchObject({ ok: true, payload: { agentProfile: "coding" } });
    const now = await carried();
    expect(now.skills.forceLoaded.toSorted()).toEqual([...AGENT_PROFILES.coding.forceLoadedSkills].toSorted());
    expect(now.skills.hinted).toEqual(["dev-frontend"]);
    expect(now.tools.forceLoaded).toEqual([...AGENT_PROFILES.coding.forceLoadedTools]);
    expect(now.registered).toEqual(profiledToolPolicy(planProfiledCreation({ profile: "coding", deny: [] })));
    expect(getAgentToolConfig(AGENT)).toMatchObject(codingLists);
    expect(readAgentProfileRow(AGENT)).toMatchObject({ profile: "coding", provenance: "chosen" });
    expect(resolveAgentProfileId(AGENT)).toBe("coding");
  });

  it("stores no copy of the type's own skills", async () => {
    await changeTo("coding");
    expect((await readPromptConfig(workspace))?.skills).toEqual({ forceLoaded: [], hinted: ["dev-frontend"] });
  });

  it("keeps the operator's own tools, skills and base prompt text, there and back", async () => {
    await setAgentToolConfig(AGENT, { group: "worker", alsoAllow: ["ui_show", "sessions_spawn"], deny: ["web_fetch"] });
    const basePrompt = { mode: "custom", customText: "Speak plainly." };
    storeSkills([...workerSkills, "house-style"], ["dev-frontend"], { basePrompt });

    await changeTo("coding");

    const coding = await carried();
    expect(coding.skills.forceLoaded).toContain("house-style");
    expect(coding.skills.forceLoaded).toContain("coding-best-practices");
    expect(coding.skills.forceLoaded).not.toContain("nano-loop");
    // A web-interface tool the operator added stays, over the type's own denial.
    expect(getAgentToolConfig(AGENT)?.alsoAllow).toEqual(["sessions_spawn", "teammate_send", "ui_show"]);
    expect(getAgentToolConfig(AGENT)?.deny).toContain("web_fetch");
    expect(getAgentToolConfig(AGENT)?.deny).not.toContain("ui_show");

    await changeTo("worker");

    expect(getAgentToolConfig(AGENT)).toMatchObject({ alsoAllow: ["sessions_spawn", "ui_show"], deny: ["web_fetch"] });
    const worker = await readPromptConfig(workspace);
    expect(worker?.skills).toEqual({ forceLoaded: [...workerSkills, "house-style"], hinted: ["dev-frontend"] });
    expect(worker?.basePrompt).toEqual(basePrompt);
  });

  it("takes a skill the operator shares with the type along when it goes back", async () => {
    await changeTo("coding");
    await changeTo("worker");
    expect((await readPromptConfig(workspace))?.skills?.hinted).toEqual(["dev-frontend"]);
  });

  it("stores the lists the page showed, edits included", async () => {
    await changeTo("coding", { alsoAllow: ["teammate_send"], deny: [...codingLists.deny, "web_search"] });
    expect(getAgentToolConfig(AGENT)).toMatchObject({
      alsoAllow: ["teammate_send"],
      deny: [...codingLists.deny, "web_search"].toSorted(),
    });
  });

  it("refuses a partial or non-array list override and keeps stored denials intact", async () => {
    await setAgentToolConfig(AGENT, { group: "worker", alsoAllow: ["sessions_spawn"], deny: ["web_fetch"] });
    const before = await everything();

    for (const extra of [
      { alsoAllow: ["sessions_spawn"] },
      { deny: ["web_fetch"] },
      { alsoAllow: null, deny: [] },
      { alsoAllow: [], deny: "web_fetch" },
      { operatorDeny: ["web_fetch"] },
      { alsoAllow: [], deny: [], operatorDeny: "web_fetch" },
    ]) {
      expect((await changeTo("coding", extra)).payload.error).toBe("invalid_lists");
    }

    expect(await everything()).toEqual(before);
  });

  it("normalizes prefixed and cased tool names when carrying lists across types", async () => {
    await setAgentToolConfig(AGENT, {
      group: "worker",
      alsoAllow: ["oc_ui_show"],
      deny: ["oc_teammate_send", "WEB_FETCH"],
    });

    expect((await changeTo("coding")).ok).toBe(true);
    expect(getAgentToolConfig(AGENT)?.alsoAllow).toEqual(["oc_ui_show"]);
    expect(getAgentToolConfig(AGENT)?.deny).toContain("oc_teammate_send");
    expect(getAgentToolConfig(AGENT)?.deny).toContain("WEB_FETCH");
    expect(getAgentToolConfig(AGENT)?.deny).not.toContain("ui_show");
  });
});

describe("a tool the operator denied that Coding denies too", () => {
  const denyByHand = async (deny: string[]) => {
    await call("agent.tools.set", { agentId: AGENT, group: "worker", alsoAllow: [], deny });
  };
  /** Denied where it counts: in the agent's registered tools, not only in the stored list. */
  const registeredDeny = async () => (await readAgentEntry(AGENT))?.tools?.deny ?? [];

  it("is still denied after Coding and back, twice over and across a restart", async () => {
    await denyByHand(["ui_show", "web_fetch"]);
    for (let round = 0; round < 2; round += 1) {
      expect((await changeTo("coding")).ok).toBe(true);
      expect(getAgentToolConfig(AGENT)?.operatorDeny).toEqual(["ui_show"]);
      loadToolConfigCache();
      expect((await changeTo("worker")).ok).toBe(true);
      expect(getAgentToolConfig(AGENT)).toMatchObject({ alsoAllow: [], deny: ["ui_show", "web_fetch"] });
      expect(getAgentToolConfig(AGENT)?.operatorDeny).toBeUndefined();
      expect(await registeredDeny()).toEqual(expect.arrayContaining(["ui_show", "web_fetch"]));
      expect(await registeredDeny()).not.toContain("panels");
    }
  });

  it("is still denied when the change is an approved request", async () => {
    await denyByHand(["ui_show"]);
    await applyAgentTypeRequest(AGENT, "coding", quiet);
    await applyAgentTypeRequest(AGENT, "worker", quiet);
    expect(getAgentToolConfig(AGENT)?.deny).toEqual(["ui_show"]);
    expect(await registeredDeny()).toContain("ui_show");
  });

  it("is still denied when a page sends its lists, one loaded before it could say whose they are included", async () => {
    await denyByHand(["ui_show"]);
    await changeTo("coding", { alsoAllow: ["teammate_send"], deny: codingLists.deny, operatorDeny: ["ui_show"] });
    expect((await call("agent.tools.get", { agentId: AGENT })).payload.operatorDeny).toEqual(["ui_show"]);
    await changeTo("worker", { alsoAllow: [], deny: ["ui_show"], operatorDeny: [] });
    expect(getAgentToolConfig(AGENT)?.deny).toEqual(["ui_show"]);

    await changeTo("coding", { alsoAllow: ["teammate_send"], deny: codingLists.deny });
    await changeTo("worker", { alsoAllow: [], deny: [] });
    expect(getAgentToolConfig(AGENT)?.deny).toEqual(["ui_show"]);
  });

  it("is still denied under a spelling the page does not match to the type's own", async () => {
    await denyByHand(["oc_ui_show"]);
    const deny = [...codingLists.deny, "oc_ui_show"];
    await changeTo("coding", { alsoAllow: ["teammate_send"], deny, operatorDeny: ["oc_ui_show"] });
    // Cleaning up the prefixed spelling while keeping `ui_show` denied keeps it the operator's.
    await call("agent.tools.set", {
      agentId: AGENT,
      group: "worker",
      alsoAllow: ["teammate_send"],
      deny: codingLists.deny,
    });
    expect(getAgentToolConfig(AGENT)?.operatorDeny).toEqual(["ui_show"]);
    await applyAgentTypeRequest(AGENT, "worker", quiet);
    expect(getAgentToolConfig(AGENT)?.deny).toContain("ui_show");
  });

  it("never grants teammate_send when the operator denied it under an oc_ spelling", async () => {
    await denyByHand(["oc_teammate_send"]);
    const deny = [...codingLists.deny, "oc_teammate_send"];
    await changeTo("coding", { alsoAllow: ["teammate_send"], deny, operatorDeny: ["oc_teammate_send"] });
    expect(getAgentToolConfig(AGENT)?.alsoAllow).toEqual([]);
    expect(holdsTeammateSendInstead((await readAgentEntry(AGENT))?.tools)).toBe(false);

    // Pre-update page sending no operatorDeny is held to the same rule.
    await changeTo("worker");
    await changeTo("coding", { alsoAllow: ["teammate_send"], deny });
    expect(getAgentToolConfig(AGENT)?.alsoAllow).toEqual([]);
    expect(holdsTeammateSendInstead((await readAgentEntry(AGENT))?.tools)).toBe(false);
  });

  it("rewrites a retired alias in operatorDeny alongside deny when cleaning stale tool names", () => {
    const pruned = removeToolNameFromStoredPolicy(
      { alsoAllow: [], deny: ["host_site", "ui_show"], operatorDeny: ["host_site", "ui_show"] },
      "host_site",
    );
    expect(pruned.stored).toEqual({
      alsoAllow: [],
      deny: ["hosting", "ui_show"],
      operatorDeny: ["hosting", "ui_show"],
    });
  });

  it("is still denied when a pre-update page moves a coding agent to another group, and comes back when explicitly removed", async () => {
    await denyByHand(["ui_show"]);
    await changeTo("coding");
    await call("agent.tools.set", { agentId: AGENT, group: "coordinator", alsoAllow: [], deny: [] });
    expect(getAgentToolConfig(AGENT)?.deny).toEqual(["ui_show"]);
    expect(getAgentToolConfig(AGENT)?.operatorDeny).toBeUndefined();

    // An updated page sending operatorDeny: [] can take the denial off during the same move.
    await changeTo("coding");
    await call("agent.tools.set", {
      agentId: AGENT,
      group: "coordinator",
      alsoAllow: [],
      deny: [],
      operatorDeny: [],
    });
    expect(getAgentToolConfig(AGENT)?.deny).toEqual([]);
  });

  it("is still denied when it was denied while the agent was a coding agent", async () => {
    await changeTo("coding");
    await applyAgentToolRequest(AGENT, { allow: [], deny: ["ui_show"] }, quiet);
    await changeTo("worker");
    expect(getAgentToolConfig(AGENT)?.deny).toEqual(["ui_show"]);
  });

  it("is still denied after other edits of the coding agent, and in another group", async () => {
    await denyByHand(["ui_show"]);
    await changeTo("coding");
    const deny = [...codingLists.deny, "web_search"];
    await call("agent.tools.set", { agentId: AGENT, group: "worker", alsoAllow: ["teammate_send"], deny });
    expect(getAgentToolConfig(AGENT)?.operatorDeny).toEqual(["ui_show"]);
    await applyAgentToolRequest(AGENT, { group: "coordinator", allow: [], deny: [] }, quiet);
    expect(getAgentToolConfig(AGENT)?.deny).toEqual(["ui_show", "web_search"]);
  });

  it("comes back once the operator takes the denial off, on the page or by approving a request", async () => {
    await denyByHand(["panels", "ui_show"]);
    await changeTo("coding");
    const deny = codingLists.deny.filter((name) => name !== "ui_show");
    await call("agent.tools.set", { agentId: AGENT, group: "worker", alsoAllow: ["teammate_send"], deny });
    await applyAgentToolRequest(AGENT, { allow: ["panels"], deny: [] }, quiet);
    await changeTo("worker");
    expect(getAgentToolConfig(AGENT)?.deny).toEqual([]);
  });

  it("is forgotten by a reset, which takes the operator's denials off", async () => {
    await denyByHand(["ui_show"]);
    await changeTo("coding");
    await call("agent.tools.set", { agentId: AGENT, clear: true });
    expect(getAgentToolConfig(AGENT)?.operatorDeny).toBeUndefined();
  });

  it("is still the operator's after a change that failed part way", async () => {
    await denyByHand(["ui_show"]);
    await changeTo("coding");
    failing.record = 1;
    expect((await changeTo("worker")).ok).toBe(false);
    expect(getAgentToolConfig(AGENT)?.operatorDeny).toEqual(["ui_show"]);
  });
});

describe("a coding agent made a worker", () => {
  it("carries what a worker does, with none of coding's denials left", async () => {
    register(AGENT, { tools: profiledToolPolicy(planProfiledCreation({ profile: "coding", deny: [] })) });
    await setAgentToolConfig(AGENT, codingLists);
    await recordChosenAgentProfile({ agentId: AGENT, profile: "coding" });
    storeSkills([], []);

    expect((await changeTo("worker")).ok).toBe(true);

    const now = await carried();
    expect(now.skills.forceLoaded.toSorted()).toEqual(workerSkills.toSorted());
    expect(now.tools.forceLoaded).toEqual([...AGENT_PROFILES.worker.forceLoadedTools]);
    expect(now.registered).toEqual(resolveTools("worker"));
    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: "worker", alsoAllow: [], deny: [] });
    expect(readAgentProfileRow(AGENT)).toMatchObject({
      profile: "worker",
      workerKind: "general",
      provenance: "chosen",
    });
  });

  it("is the kind of worker it was before", async () => {
    await recordChosenAgentProfile({ agentId: AGENT, profile: "worker", workerKind: "designer" });
    storeSkills(workerKindForceLoadedSkills("designer"), []);

    await changeTo("coding");
    expect((await carried()).skills.forceLoaded).not.toContain("job-worker-creative");
    await changeTo("worker");

    expect(readAgentProfileRow(AGENT)).toMatchObject({ profile: "worker", workerKind: "designer" });
    expect((await carried()).skills.forceLoaded).toContain("job-worker-creative");
  });
});

describe("what a change leaves alone", () => {
  it("never writes the role text", async () => {
    const { role } = await everything();
    await changeTo("coding");
    await changeTo("worker");
    expect((await everything()).role).toBe(role);
  });

  it("keeps explicit denials when moving a coding agent to another group via agent.tools.set", async () => {
    await changeTo("coding");
    await call("agent.tools.set", { agentId: AGENT, group: "coordinator", alsoAllow: [], deny: ["ui_show"] });
    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: "coordinator", alsoAllow: [], deny: ["ui_show"] });
    expect(resolveAgentProfileId(AGENT)).toBe("coordinator");
  });

  it("leaves a coding agent's own denials behind when an approved group request moves it", async () => {
    await setAgentToolConfig(AGENT, { group: "worker", deny: ["web_fetch"] });
    await changeTo("coding");
    await applyAgentToolRequest(AGENT, { group: "coordinator", allow: [], deny: ["ui_show"] }, quiet);
    expect(getAgentToolConfig(AGENT)).toMatchObject({
      group: "coordinator",
      alsoAllow: [],
      deny: ["ui_show", "web_fetch"],
    });
    expect(resolveAgentProfileId(AGENT)).toBe("coordinator");
  });
});

describe("an agent whose type is not the operator's to change", () => {
  const refusedAs = async (agentId: string, reason: string) => {
    const before = {
      override: getAgentToolConfig(agentId),
      row: readAgentProfileRow(agentId),
      entry: await readAgentEntry(agentId),
    };
    const response = await call("agent.tools.set", { agentId, profile: "coding" });
    expect(response).toMatchObject({ ok: false, payload: { error: "type_not_changed" } });
    expect(response.payload.message).toContain(reason);
    await expect(applyAgentTypeRequest(agentId, "coding", quiet)).rejects.toThrow(reason);
    expect((await call("agent.tools.get", { agentId })).payload.typeFixedBecause).toContain(reason);
    expect({
      override: getAgentToolConfig(agentId),
      row: readAgentProfileRow(agentId),
      entry: await readAgentEntry(agentId),
    }).toEqual(before);
  };

  it("is refused with the reason, and nothing is written", async () => {
    register("website", { sandbox: { mode: "all" } });
    register("nova", { default: true });
    register("coordinator");
    register("remote", { runtime: { type: "a2a" } });
    register("claude");
    register("harness-row");
    await recordChosenAgentProfile({ agentId: "harness-row", profile: "harness" });
    register("robot");
    await setAgentHarness(defaultAgentHarnessRow("robot", "claude"));

    await refusedAs("website", "sandboxed");
    await refusedAs("nova", "main agent");
    await refusedAs("coordinator", "system agents");
    await refusedAs("remote", "another installation");
    await refusedAs("claude", "coding harness");
    await refusedAs("harness-row", "coding harness");
    await refusedAs("robot", "coding harness");
  });

  it("is a system agent however its id is spelled", () => {
    // Asked directly: an agent file whose id is not in lower case is skipped, so no such agent can be registered here.
    expect(agentTypeChangeRefusal("Coordinator", { id: "Coordinator" }, undefined)).toContain("system agents");
  });

  it("refuses the implicit default agent when no entry marks default", async () => {
    fs.rmSync(path.join(directory, "agents", "main"), { recursive: true, force: true });
    register("alpha");
    forgetCaches();
    await refusedAs("alpha", "main agent");
  });

  it("is refused for Engram, an unknown agent and a type that is none of the two", async () => {
    expect((await call("agent.tools.set", { agentId: "engram", profile: "coding" })).payload.error).toBe(
      "protected_system_agent",
    );
    expect((await call("agent.tools.set", { agentId: "Engram", profile: "coding" })).payload.error).toBe(
      "protected_system_agent",
    );
    expect((await call("agent.tools.set", { agentId: "nobody", profile: "coding" })).payload.error).toBe(
      "unknown_agent",
    );
    for (const profile of ["main", "public", "harness", "Coding", "", null, ["coding"]]) {
      expect((await call("agent.tools.set", { agentId: AGENT, profile })).payload.error).toBe("invalid_profile");
    }
    expect(resolveAgentProfileId(AGENT)).toBe("worker");
  });

  it("needs the replacement confirmed when its tools were written by hand", async () => {
    register(AGENT, { tools: { allow: ["read"] } });
    const refused = await changeTo("coding");
    expect(refused.payload.error).toBe("agent_policy_replacement_requires_confirmation");
    expect(await agentTypeRequestRefusal(AGENT, "coding")).toContain("custom restricted tool policy");
    expect(getAgentToolConfig(AGENT)).toBeNull();

    expect((await changeTo("coding", { replaceAgentPolicy: true })).ok).toBe(true);
    expect((await readAgentEntry(AGENT))?.tools.allow).toBeUndefined();
    expect(resolveAgentProfileId(AGENT)).toBe("coding");
  });
});

describe("a change that fails part way", () => {
  it.each(["registration", "skills", "record"] as const)(
    "puts everything back when the %s write fails",
    async (part) => {
      await setAgentToolConfig(AGENT, { group: "worker", deny: ["web_fetch"] });
      const before = await everything();
      failing[part] = 1;

      const response = await changeTo("coding");

      expect(response).toMatchObject({ ok: false, payload: { error: "type_not_changed" } });
      expect(response.payload.message).toBe(`Not changed: ${part} write failed`);
      const after = await everything();
      expect(after.override).toMatchObject({ group: "worker", alsoAllow: [], deny: ["web_fetch"] });
      expect({ ...after, override: null }).toEqual({ ...before, override: null });
    },
  );

  it("says which part is left when putting it back fails too, and still puts back the other parts", async () => {
    const before = await everything();
    failing.skills = 1;
    failing.overrideRollback = true;

    const response = await changeTo("coding");
    expect(response.payload.message).toContain("its tool override could not be put back");
    // Registration was still restored independently even though the tool override rollback failed.
    expect((await readAgentEntry(AGENT))?.tools).toEqual(before.registered);
    expect(readAgentProfileRow(AGENT)).toEqual(before.row);

    // Conversely, a registration rollback failure still restores the tool override.
    await call("agent.tools.set", { agentId: AGENT, clear: true });
    failing.skills = 1;
    failing.registrationRollback = true;
    const response2 = await changeTo("coding");
    expect(response2.payload.message).toContain("its registration could not be put back");
    expect(getAgentToolConfig(AGENT)).toBeNull();
  });

  it("changes nothing when the skills file cannot be read or has malformed lists", async () => {
    fs.writeFileSync(path.join(workspace, "prompt-config.json"), "{ not json");
    const before = await everything();
    expect((await changeTo("coding")).payload.message).toContain("prompt-config.json could not be read");
    expect(await everything()).toEqual(before);

    fs.writeFileSync(
      path.join(workspace, "prompt-config.json"),
      JSON.stringify({ version: 2, basePrompt: { mode: "custom" }, skills: { forceLoaded: "bad", hinted: [] } }),
    );
    const beforeMalformed = await everything();
    expect((await changeTo("coding")).ok).toBe(false);
    expect(await everything()).toEqual(beforeMalformed);
  });
});

describe("two changes at once", () => {
  it("run one after the other, and the second is told it is already done", async () => {
    const [first, second] = await Promise.all([changeTo("coding"), changeTo("coding")]);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, payload: { message: "Not changed: it is already a coding agent." } });
    expect((await readPromptConfig(workspace))?.skills).toEqual({ forceLoaded: [], hinted: ["dev-frontend"] });
  });

  it("serializes a type change with a concurrent group save on the same agent", async () => {
    const [typeRes, groupRes] = await Promise.all([
      changeTo("coding"),
      call("agent.tools.set", { agentId: AGENT, group: "coordinator", alsoAllow: [], deny: ["web_fetch"] }),
    ]);
    expect(typeRes.ok).toBe(true);
    expect(groupRes.ok).toBe(true);
    expect(resolveAgentProfileId(AGENT)).toBe("coordinator");
    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: "coordinator", deny: ["web_fetch"] });
  });
});

describe("an approved request to change the type", () => {
  it("makes the same change, and is refused for the type the agent already has", async () => {
    expect(await agentTypeRequestRefusal(AGENT, "coding")).toBeNull();
    await applyAgentTypeRequest(AGENT, "coding", quiet);
    expect(getAgentToolConfig(AGENT)).toMatchObject(codingLists);
    expect(resolveAgentProfileId(AGENT)).toBe("coding");
    await expect(applyAgentTypeRequest(AGENT, "coding", quiet)).rejects.toThrow("already a coding agent");
  });

  it("is checked again when it is approved", async () => {
    register(AGENT, { sandbox: { mode: "all" } });
    await expect(applyAgentTypeRequest(AGENT, "coding", quiet)).rejects.toThrow("sandboxed");
    expect(getAgentToolConfig(AGENT)).toBeNull();
  });

  it("is not raised for an agent that is neither a worker nor a coding agent", async () => {
    await call("agent.tools.set", { agentId: AGENT, group: "coordinator" });
    expect(await agentTypeRequestRefusal(AGENT, "coding")).toContain("neither a worker nor a coding agent");
  });
});

describe("the page's catalogue", () => {
  it("lists both types with the lists each puts on an agent", async () => {
    const { payload } = await call("agent.tools.catalogue", {});
    expect(payload.types).toEqual([
      expect.objectContaining({ id: "worker", label: "Worker", group: "worker", alsoAllow: [], deny: [] }),
      expect.objectContaining({ id: "coding", label: "Coding", ...codingLists }),
    ]);
  });
});
