/**
 * An agent created with a lean profile starts with exactly what the profile
 * gives, less the tools its creator took away, and keeps it.
 *
 * Phase 2 of agent profiles (private-repo/1p/plans/agent-profiles/PLAN.md,
 * "Choosing a profile"). The agents here are made the real way, through
 * `agent_create`, and then put through what a restart does to them: the
 * TOOL_CONFIG_VERSION reconcile of the stored tool overrides, the boot sweep
 * (`ensureCoreAgents`, which rebuilds every tool policy and strips worker hints
 * from every prompt-config.json) and the boot's fill of `agent_profiles`. What
 * a turn is built from -- the stored override, the resolved policy, the
 * allowlist, the skills, the profile row and what it resolves to -- is read
 * before and after. The harness is
 * agent-provision-boot-idempotency.test.ts's: a real config, a real sweep, an
 * in-memory store.
 *
 * The choice is for starting lean, not for handing out authority: a creating
 * agent names a lean profile and takes tools away, and can add none, so the new
 * agent never holds a tool that creation without a profile would not have
 * given it. Nothing is compared with the creator and nobody is asked. The one
 * tool that is not the group's is the coding profile's own: `teammate_send`,
 * the send-only form it holds in place of `teammate`.
 *
 * Phase 3 adds the coding profile, the first whose skills, loaded tools and
 * base prompt blocks are the profile's and nothing else: the cases at the end
 * hold an agent created with it to exactly that, at creation, after a restart
 * and when a person types into its chat.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../runtime/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  workspaceFindByLocalPath: vi.fn(async () => null),
  ensureNamedWorkspaceForLocalPath: vi.fn(async () => ({ id: "ws-test", isDefault: true })),
}));
vi.mock("../../runtime/src/projects/entity-links.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureProjectEntityLinked: vi.fn(),
}));
vi.mock("../../runtime/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteLinksForEntity: vi.fn(),
  resolveCreationProjectIds: () => [],
}));
// The real write. It records what each registration attempt of agent_create
// came to, and can hold the attempts back until `together` of them have
// arrived, so creations of one id all pass the early "already exists" check.
const registrations = vi.hoisted(() => ({
  outcomes: [] as unknown[],
  together: 1,
  waiting: [] as Array<() => void>,
}));
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/config/mutate.js")>();
  return {
    ...actual,
    mutateConfigFile: (async (mutate, options) => {
      if (options?.label !== "agent-create") {
        return await actual.mutateConfigFile(mutate, options);
      }
      if (registrations.waiting.length + 1 < registrations.together) {
        await new Promise<void>((resolve) => registrations.waiting.push(resolve));
      } else {
        registrations.waiting.splice(0).forEach((release) => release());
      }
      const outcome = await actual.mutateConfigFile(mutate, options);
      registrations.outcomes.push(outcome);
      return outcome;
    }) as typeof actual.mutateConfigFile,
  };
});

import { fillGuessedAgentProfiles } from "../../runtime/src/agents/agent-profiles/fill.js";
import { invalidateAgentProfileFactsCache } from "../../runtime/src/agents/agent-profiles/guess.js";
import { HARNESS_WITHOUT_TOOLS, WEB_INTERFACE_TOOLS } from "../../runtime/src/agents/agent-profiles/layers.js";
import { getAgentHarness } from "../../runtime/src/agents/agent-harness/store.js";
import { resolveAgentProfileId, resolveAgentPromptBlocks } from "../../runtime/src/agents/agent-profiles/resolve.js";
import { readAgentProfileRow, recordChosenAgentProfile } from "../../runtime/src/agents/agent-profiles/store.js";
import { AGENT_PROFILES } from "../../runtime/src/agents/agent-profiles/table.js";
import { PLUGIN_STATE_BASENAME } from "../../runtime/src/agents/agent-record/plugin-state-file.js";
import { genericProfileStrengths, readAgentProfile } from "../../runtime/src/agents/agent-registry.js";
import { harnessDefinition } from "../../runtime/src/canon/harnesses/index.js";
import {
  DEPRECATED_FORCE_LOADED_SKILLS,
  getDefaultConfig,
  getEffectiveSkillsConfig,
  getEffectiveToolsConfig,
  readPromptConfig,
} from "../../runtime/src/agents/prompt-config/config.js";
import { buildSkillSections } from "../../runtime/src/agents/prompt/skill-injections.js";
import { CORE_AGENTS } from "../../runtime/src/agents/registry/agent-entry-canon.js";
import { createAgentCreateTool } from "../../runtime/src/agents/registry/create.js";
import { requiredRuntimeToolNames } from "../../runtime/src/agents/required-runtime-tools.js";
import { teardownAgentRegistration } from "../../runtime/src/agents/registry/delete.js";
import { getAgentTitle, loadAgentTitleCache, setAgentTitle } from "../../runtime/src/agents/registry/title.js";
import { getAgentOwner, loadAgentOwnershipCache, setAgentOwner } from "../../runtime/src/agents/sandbox/ownership.js";
import { agentUsageHandlers } from "../../runtime/src/agents/usage/rpc.js";
import { ensureCoreAgents } from "../../runtime/src/agents/registry/provision.js";
import { resolveAgentTools } from "../../runtime/src/agents/registry/provision-tool-policy.js";
import { setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import { resolveTools } from "../../runtime/src/agents/tools/policy/agent-groups.js";
import { readAgentToolAllowlistSync } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { resolveToolVisibilityFromInputs } from "../../runtime/src/agents/tools/policy/visibility.js";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
  TOOL_CONFIG_VERSION,
} from "../../runtime/src/agents/tools/registry/agent-tool-config.js";
import { listTools, recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import { isKnownCoreToolId } from "../../runtime/src/agents/tool-catalog.js";
import { playerOneConfigHomePath, playerOneStatePath } from "../../runtime/src/canon/paths.js";
import {
  loadExecApprovals,
  resolveExecApprovalsFromFile,
  resolveExecPermissionMode,
  saveExecApprovals,
} from "../../runtime/src/infra/exec-approvals.js";
import { clearConfigSnapshotCache } from "../../runtime/src/config/io.js";
import {
  agentCardPictureDigestOf,
  readAgentCardName,
} from "../../runtime/src/flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../../runtime/src/flowdown/runtime/agent-card.js";
import { getContact } from "../../runtime/src/flowdown/runtime/contacts.js";
import { DEFAULT_HARNESS_INSTRUCTIONS } from "../../runtime/src/agents/agent-harness/home.js";
import { readHarnessPictureSource } from "../../runtime/src/agents/agent-harness/picture.js";
import { composeAgentsIntoConfig, SKIP_WRITE } from "../../runtime/src/config/mutate.js";
import { closePlayerOneDb } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

let stateDir: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();
const quiet = { info: () => {}, warn: () => {} };

function composed(): { agents: { list: Array<Record<string, any>> } } {
  return composeAgentsIntoConfig(JSON.parse(fs.readFileSync(configPath, "utf-8"))) as never;
}

function entryOf(agentId: string): Record<string, any> {
  const entry = composed().agents.list.find((agent) => agent.id === agentId);
  if (!entry) {
    throw new Error(`${agentId} is not registered`);
  }
  return entry;
}

async function create(params: Record<string, unknown>) {
  const result = await createAgentCreateTool().execute("call", {
    name: params.agentId,
    domain: "general",
    ...params,
  });
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);
}

/** Everything a turn of the agent is built from that a creation decides. */
async function carried(agentId: string) {
  const entry = entryOf(agentId);
  const promptConfig = await readPromptConfig(entry.workspace);
  const skills = getEffectiveSkillsConfig(promptConfig!, agentId, false);
  return {
    stored: getAgentToolConfig(agentId),
    policy: entry.tools,
    resolved: resolveAgentTools(agentId, "worker", false, false),
    allowlist: [...(readAgentToolAllowlistSync(agentId) ?? [])].toSorted(),
    forceLoaded: [...skills.forceLoaded].toSorted(),
    hinted: [...skills.hinted].toSorted(),
    cardRole: readAgentProfile(agentId)?.role,
    row: readAgentProfileRow(agentId),
    profile: resolveAgentProfileId(agentId),
  };
}

/** What a restart does: the version reconcile of the stored overrides, the sweep, the fill of agent_profiles. */
async function restart() {
  const statePath = playerOneStatePath(PLUGIN_STATE_BASENAME);
  const state = JSON.parse(fs.readFileSync(statePath, "utf-8"));
  state.toolConfigVersion = TOOL_CONFIG_VERSION - 1;
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  loadToolConfigCache();
  expect(JSON.parse(fs.readFileSync(statePath, "utf-8")).toolConfigVersion).toBe(TOOL_CONFIG_VERSION);
  await ensureCoreAgents(quiet);
  clearConfigSnapshotCache();
  invalidateAgentProfileFactsCache();
  expect(await fillGuessedAgentProfiles()).toMatchObject({ failed: [], registryUnreadable: false });
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-created-with-profile-"));
  configPath = path.join(stateDir, "1p.json");
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  const mainWorkspace = path.join(stateDir, "workspace-main");
  fs.mkdirSync(mainWorkspace, { recursive: true });
  fs.writeFileSync(
    configPath,
    `${JSON.stringify({ agents: { list: [{ id: "main", default: true, workspace: mainWorkspace }] } }, null, 2)}\n`,
  );
  fs.writeFileSync(playerOneStatePath(PLUGIN_STATE_BASENAME), `${JSON.stringify({}, null, 2)}\n`);
  loadToolConfigCache();
  clearConfigSnapshotCache();
  setOrchestrationDbPathForTests(":memory:");
  closePlayerOneDb();
  invalidateAgentProfileFactsCache();
  setCatalogue([]);
  registrations.outcomes.length = 0;
  registrations.together = 1;
  // A booted instance's catalogue: every tool the worker group names is
  // registered, so the tool names a creation passes are ones this instance knows.
  // So is each tool a profile gives in place of one of its group's, which no
  // group names. The registry is one map for the process, seeded with the
  // built-in mirror by the first copy of the catalogue to be evaluated. Here
  // that is runtime/dist's, which this file's imports reach, and a runner may
  // have built it from another commit: its mirror then lacks the tool.
  const givenInPlace = Object.values(AGENT_PROFILES).flatMap((profile) => Object.values(profile.inPlaceOf ?? {}));
  for (const name of [...(resolveTools("worker").alsoAllow ?? []), ...givenInPlace]) {
    if (!isKnownCoreToolId(name)) {
      recordPluginTool({ name, description: `${name} (test)` });
    }
  }
});

afterEach(() => {
  setCatalogue([]);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("an agent created with a lean profile and a deny", () => {
  it("starts with exactly that, and a restart changes none of it", async () => {
    const created = await create({
      agentId: "atlas",
      profile: "worker",
      tools: { deny: ["audio_say", "EXEC"] },
    });
    expect(created).toMatchObject({
      created: true,
      agentId: "atlas",
      profile: "worker",
      tools: { group: "worker", deny: ["audio_say", "exec"] },
    });
    expect(created.profileNotes).toBeUndefined();

    const before = await carried("atlas");
    expect(before.stored).toMatchObject({ group: "worker", alsoAllow: [], deny: ["audio_say", "exec"] });
    // The registration is what the boot sweep resolves from the stored override.
    expect(before.policy).toEqual(before.resolved);
    expect(before.policy.profile).toBe("coding");
    expect(before.policy.deny).toEqual(["audio_say", "exec"]);
    expect(before.allowlist).not.toContain("audio_say");
    expect(before.allowlist).not.toContain("exec");
    expect(before.allowlist).toEqual(expect.arrayContaining(["task_complete", "tools_load"]));
    expect(before.forceLoaded).toEqual([...new Set(AGENT_PROFILES.worker.forceLoadedSkills)].toSorted());
    expect(before.hinted).toEqual([...AGENT_PROFILES.worker.hintedSkills].toSorted());
    expect(before.cardRole).toBe("worker");
    // The choice is a chosen row of agent_profiles, and it is what resolves.
    expect(before.row).toEqual({ agentId: "atlas", profile: "worker", provenance: "chosen" });
    expect(before.profile).toBe("worker");

    await restart();
    const after = await carried("atlas");
    expect({ ...after, stored: { ...after.stored, updatedAt: 0 } }).toEqual({
      ...before,
      stored: { ...before.stored, updatedAt: 0 },
    });
  });

  it("holds no tool that an agent created without a profile lacks, at creation and after a restart", async () => {
    // A tool the operator made and gave to every worker: the boot sweep adds
    // it to an agent's registration, with or without a profile.
    setCatalogue([
      {
        name: "crm_lookup",
        description: "test",
        input_schema: { type: "object", properties: {} },
        impl: { kind: "http", method: "GET", url: "https://example.invalid/" },
        response: { fields: [] },
        availableToGroups: ["worker"],
        createdAt: "2026-11-11T00:00:00Z",
        createdBy: "main",
        version: 1,
      } as never,
    ]);
    expect(await create({ agentId: "plain" })).toMatchObject({ created: true });
    expect(await create({ agentId: "lean", profile: "worker" })).toMatchObject({ created: true });
    expect(await create({ agentId: "leaner", profile: "worker", tools: { deny: ["exec"] } })).toMatchObject({
      created: true,
    });
    expect(await create({ agentId: "kit", profile: "coding" })).toMatchObject({ created: true });

    // No profile adds a name now: the coding profile's `teammate_send` is in
    // the worker group itself since it became every worker's messaging tool by
    // default (TOOL_CONFIG_VERSION 20), so the coder only takes `teammate` away.
    const added: Record<string, string[]> = { lean: [], leaner: [], kit: [] };
    const check = async () => {
      const plain = await carried("plain");
      for (const id of ["lean", "leaner", "kit"]) {
        const lean = await carried(id);
        expect(lean.policy.profile, id).toBe(plain.policy.profile);
        expect(lean.policy.allow, id).toBeUndefined();
        expect(
          (lean.policy.alsoAllow as string[]).filter((tool) => !plain.policy.alsoAllow.includes(tool)),
          id,
        ).toEqual(added[id]);
        expect(
          lean.allowlist.filter((tool) => !plain.allowlist.includes(tool)),
          id,
        ).toEqual(added[id]);
      }
      expect(plain.allowlist).toContain("teammate");
      expect((await carried("kit")).allowlist).not.toContain("teammate");
      return plain;
    };
    expect((await check()).policy.alsoAllow).not.toContain("crm_lookup");
    await restart();
    expect((await check()).policy.alsoAllow).toContain("crm_lookup");
    expect((await carried("lean")).policy.alsoAllow).toContain("crm_lookup");
    expect((await carried("leaner")).allowlist).not.toContain("exec");
    expect((await carried("kit")).allowlist).not.toContain("ui_show");
  });

  it("leaves an agent created without one exactly as before profiles", async () => {
    expect(await create({ agentId: "plain" })).toMatchObject({ created: true });
    const plain = await carried("plain");
    expect(plain.stored).toBeNull();
    // Nobody chose: its row is the guess, there at once and not at the next boot.
    expect(plain.row).toMatchObject({ profile: "worker", provenance: "guessed" });
    expect(plain.profile).toBe("worker");
    expect(plain.cardRole).toBe("worker");
    const promptConfig = await readPromptConfig(entryOf("plain").workspace);
    expect(promptConfig?.skills).toEqual({ forceLoaded: [], hinted: [] });
    expect(entryOf("plain").tools).toEqual({
      profile: "coding",
      alsoAllow: [
        "web_search",
        "web_fetch",
        "browser",
        "oc_message",
        "oc_agents_list",
        ...resolveTools("worker").alsoAllow!,
      ],
    });

    // And it is the row the boot's fill would have written: the fill changes nothing.
    await restart();
    expect(readAgentProfileRow("plain")).toEqual(plain.row);
    expect(resolveAgentProfileId("plain")).toBe("worker");
  });

  it("gives an agent created without one no chosen row, whatever an earlier agent of its id left", async () => {
    // What an older image's delete, or a registration removed by hand, leaves:
    // the profile chosen for an agent that is gone.
    await recordChosenAgentProfile({ agentId: "ghost", profile: "main" });
    expect(resolveAgentProfileId("ghost")).toBe("main");

    expect(await create({ agentId: "ghost" })).toMatchObject({ created: true });

    // Its row records what it is, not what its predecessor was, now and after a boot.
    expect(readAgentProfileRow("ghost")).toMatchObject({ profile: "worker", provenance: "guessed" });
    expect(resolveAgentProfileId("ghost")).toBe("worker");
    await restart();
    expect(readAgentProfileRow("ghost")).toMatchObject({ profile: "worker", provenance: "guessed" });
  });
});

describe("two creations of one id in one message", () => {
  it("leave the winner's stored deny and row intact: the one that lost the registration writes neither", async () => {
    registrations.together = 2;
    const [first, second] = await Promise.all([
      create({ agentId: "twin", profile: "worker", tools: { deny: ["exec"] } }),
      create({ agentId: "twin", profile: "worker", tools: { deny: ["audio_say"] } }),
    ]);

    // Both passed the early "already exists" check and reached the
    // registration, where one lost to the other.
    expect(registrations.outcomes).toHaveLength(2);
    expect(registrations.outcomes.filter((outcome) => outcome === SKIP_WRITE)).toHaveLength(1);
    expect([first.created, second.created].toSorted()).toEqual([false, true]);
    const winner = first.created ? first : second;

    const twin = await carried("twin");
    expect(twin.stored).toMatchObject({ group: "worker", deny: winner.tools.deny });
    expect(twin.policy.deny).toEqual(winner.tools.deny);
    expect(twin.row).toEqual({ agentId: "twin", profile: "worker", provenance: "chosen" });

    await restart();
    const after = await carried("twin");
    expect(after.stored).toMatchObject({ group: "worker", deny: winner.tools.deny });
    expect(after.policy.deny).toEqual(winner.tools.deny);
  });

  it("leave the winner's when the later one comes after it and names no profile", async () => {
    expect(await create({ agentId: "atlas", profile: "worker", tools: { deny: ["exec"] } })).toMatchObject({
      created: true,
    });
    expect(await create({ agentId: "atlas" })).toMatchObject({ created: false });
    expect(getAgentToolConfig("atlas")).toMatchObject({ group: "worker", deny: ["exec"] });
    expect(readAgentProfileRow("atlas")).toMatchObject({ profile: "worker", provenance: "chosen" });
  });
});

describe("creations of different ids in one message", () => {
  it("keep every agent's stored override, owner, title and preload list: no writer of plugin-state.json undoes another's", async () => {
    // One creation writes four sections of the one file. Each write used to
    // read the whole file and write it back, so two creations that overlapped
    // lost whichever entry was read before the other's write landed.
    const ids = ["amber", "birch", "cedar", "dune", "elm"];
    const made = await Promise.all(
      ids.map((agentId) =>
        create({ agentId, profile: "worker", title: `Title ${agentId}`, tools: { deny: ["exec"] } }),
      ),
    );
    expect(made.map((result) => result.created)).toEqual(ids.map(() => true));

    const state = JSON.parse(fs.readFileSync(playerOneStatePath(PLUGIN_STATE_BASENAME), "utf-8"));
    for (const agentId of ids) {
      expect(state.toolConfig[agentId]).toMatchObject({ group: "worker", deny: ["exec"] });
      expect(state.ownerAgent[agentId]).toBe("main");
      expect(state.agentTitle[agentId]).toBe(`Title ${agentId}`);
      expect(Array.isArray(state.preloadSkills[agentId])).toBe(true);
      expect(getAgentToolConfig(agentId)).toMatchObject({ deny: ["exec"] });
    }
  });
});

describe("a deleted agent that was created with a profile", () => {
  it("takes its stored tool override and its row with it: a new agent of the id starts clean", async () => {
    expect(await create({ agentId: "phoenix", profile: "worker", tools: { deny: ["exec"] } })).toMatchObject({
      created: true,
    });
    expect(getAgentToolConfig("phoenix")).toMatchObject({ deny: ["exec"] });

    const report = await teardownAgentRegistration({ agentId: "phoenix", agentEntry: entryOf("phoenix") });
    expect(report.registrationRemoved).toBe(true);
    expect(getAgentToolConfig("phoenix")).toBeNull();
    expect(readAgentProfileRow("phoenix")).toBeUndefined();
    clearConfigSnapshotCache();
    invalidateAgentProfileFactsCache();

    expect(await create({ agentId: "phoenix" })).toMatchObject({ created: true });
    const reborn = await carried("phoenix");
    expect(reborn.stored).toBeNull();
    expect(reborn.policy.deny).toBeUndefined();
    expect(reborn.row).toMatchObject({ profile: "worker", provenance: "guessed" });

    // The boot sweep finds no override to rebuild the old deny from.
    await restart();
    const after = await carried("phoenix");
    expect(after.stored).toBeNull();
    expect(after.policy.deny).toBeUndefined();
    expect(after.policy).toEqual(resolveTools("worker"));
  });

  it("leaves no entry in any section of plugin-state.json, so a new agent of the id has no title, usage or owner of its predecessor", async () => {
    // The teardown removed the tool override and looked for the preload list
    // in a file that was not there; the owner, the title and the usage count
    // had no remover at all, and 50 such entries were stranded on the dev host.
    const sectionsNaming = (agentId: string) => {
      const state = JSON.parse(fs.readFileSync(playerOneStatePath(PLUGIN_STATE_BASENAME), "utf-8"));
      return Object.keys(state).filter(
        (key) => state[key] && typeof state[key] === "object" && agentId in state[key],
      );
    };
    expect(
      await create({ agentId: "wren", profile: "worker", title: "Coder", ownerAgentId: "boss", tools: { deny: ["exec"] } }),
    ).toMatchObject({ created: true });
    expect(await create({ agentId: "kept", title: "Writer" })).toMatchObject({ created: true });
    const usage = vi.fn();
    await agentUsageHandlers["agent-usage.record"]!({ params: { agentId: "wren" }, respond: usage } as never);
    // THE CONTROL: all five sections name it, with what creation was told.
    expect(sectionsNaming("wren").toSorted()).toEqual(
      ["agentTitle", "agentUsage", "ownerAgent", "preloadSkills", "toolConfig"].toSorted(),
    );
    expect(getAgentOwner("wren")).toBe("boss");
    expect(getAgentTitle("wren")).toBe("Coder");

    const report = await teardownAgentRegistration({ agentId: "wren", agentEntry: entryOf("wren") });
    expect(report.steps.filter((step) => step.step.startsWith("stored_") && !step.ok)).toEqual([]);
    expect(sectionsNaming("wren")).toEqual([]);
    expect(getAgentOwner("wren")).toBeNull();
    expect(getAgentTitle("wren")).toBeNull();
    expect(sectionsNaming("kept").toSorted()).toEqual(["agentTitle", "ownerAgent", "preloadSkills"]);
    clearConfigSnapshotCache();
    invalidateAgentProfileFactsCache();

    // A new agent of the id, given no title and no owner: it has what
    // creation gives every agent and nothing of the one before it.
    const reborn = async () => {
      const state = JSON.parse(fs.readFileSync(playerOneStatePath(PLUGIN_STATE_BASENAME), "utf-8"));
      return {
        owner: getAgentOwner("wren"),
        title: getAgentTitle("wren"),
        usage: state.agentUsage?.wren,
        stored: getAgentToolConfig("wren"),
        row: readAgentProfileRow("wren"),
      };
    };
    expect(await create({ agentId: "wren" })).toMatchObject({ created: true });
    const fresh = { owner: "main", title: null, usage: undefined, stored: null };
    expect(await reborn()).toMatchObject({ ...fresh, row: { profile: "worker", provenance: "guessed" } });

    await restart();
    loadAgentOwnershipCache();
    loadAgentTitleCache();
    expect(await reborn()).toMatchObject({ ...fresh, row: { profile: "worker", provenance: "guessed" } });
  });
});

describe("an agent created under an id whose registration was taken away by hand", () => {
  // A delete clears everything stored about an agent. A registration removed
  // by hand, or deleted by a build from before that removal, leaves its tool
  // override, title, owner and chosen row, and the boot's one-time clear keeps
  // the override on purpose. Creation settles the new agent's stored record
  // once its registration is durable (agents/agent-record/settle.ts).
  async function leftByAnEarlierAgent(agentId: string) {
    await setAgentToolConfig(agentId, { group: "coordinator", deny: ["exec"] });
    await setAgentTitle(agentId, "Lead");
    await setAgentOwner(agentId, "boss");
    await recordChosenAgentProfile({ agentId, profile: "coordinator" });
  }

  it("starts with none of the earlier agent's tool group, denied tools, title or row, at creation and after a restart", async () => {
    await leftByAnEarlierAgent("ghost");
    // THE CONTROL: the override is stored under the id, where the next boot's
    // sweep would resolve a new agent of that id from it.
    expect(getAgentToolConfig("ghost")).toMatchObject({ group: "coordinator", deny: ["exec"] });

    expect(await create({ agentId: "ghost" })).toMatchObject({ created: true });

    const ghost = await carried("ghost");
    expect(ghost.stored).toBeNull();
    expect(getAgentTitle("ghost")).toBeNull();
    // The owner is the one this creation recorded, not the earlier agent's.
    expect(getAgentOwner("ghost")).toBe("main");
    expect(ghost.row).toMatchObject({ profile: "worker", provenance: "guessed" });
    expect(ghost.profile).toBe("worker");

    await restart();
    loadAgentOwnershipCache();
    loadAgentTitleCache();
    const after = await carried("ghost");
    expect(after.stored).toBeNull();
    expect(after.policy).toEqual(resolveTools("worker"));
    expect(after.row).toEqual(ghost.row);
    expect(getAgentTitle("ghost")).toBeNull();
    expect(getAgentOwner("ghost")).toBe("main");
  });

  it("keeps the title and the owner its own creation gave it, and a chosen profile's override", async () => {
    await leftByAnEarlierAgent("shade");

    expect(
      await create({ agentId: "shade", profile: "worker", title: "Writer", ownerAgentId: "editor", tools: { deny: ["audio_say"] } }),
    ).toMatchObject({ created: true });

    expect(getAgentTitle("shade")).toBe("Writer");
    expect(getAgentOwner("shade")).toBe("editor");
    const shade = await carried("shade");
    expect(shade.stored).toMatchObject({ group: "worker", deny: ["audio_say"] });
    expect(shade.row).toEqual({ agentId: "shade", profile: "worker", provenance: "chosen" });
  });

  it("has its own name on a contact card of its own, not the earlier agent's name and emoji", async () => {
    // The card went with a delete; a registration removed by hand left it,
    // and creation keeps a card it finds under the id.
    const left = ensureAgentCard({ agentId: "wraith", name: "Old Wraith", emoji: "👻" });
    expect(readAgentCardName("wraith")).toMatchObject({ contactId: left.id, name: "Old Wraith", emoji: "👻" });

    expect(await create({ agentId: "wraith", name: "New Wraith" })).toMatchObject({ created: true });

    const card = readAgentCardName("wraith");
    expect(card?.name).toBe("New Wraith");
    expect(card?.emoji).not.toBe("👻");
    expect(card?.contactId).not.toBe(left.id);

    // An agent of an id nobody had keeps the card its creation made for it:
    // the settling takes away an earlier agent's card and no other.
    expect(await create({ agentId: "firstborn", name: "First Born" })).toMatchObject({ created: true });
    expect(readAgentCardName("firstborn")?.name).toBe("First Born");
  });
});

describe("an id the instance keeps for its own agents", () => {
  it("is refused by agent_create: nothing is registered, and what the operator stored for the built-in agent stays", async () => {
    // A boot on which the built-in agents' registrations could not be read:
    // they are missing from the roster, and what is stored under their ids is
    // still the operator's. A creation there would register a worker under
    // the id, and settling it would clear the stored override.
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: [] } }, null, 2)}\n`);
    clearConfigSnapshotCache();
    await setAgentToolConfig("main", { group: "main", deny: ["exec"] });
    await setAgentToolConfig("coordinator", { group: "coordinator", deny: ["exec"] });
    const coreIds = CORE_AGENTS.map((agent) => agent.id);
    expect(coreIds).toEqual(expect.arrayContaining(["general", "coordinator", "engram", "passthrough"]));

    for (const agentId of ["main", "Main", ...coreIds]) {
      const refused = await create({ agentId });
      expect(refused.error, agentId).toBe("reserved_id");
      expect(refused.created, agentId).toBeUndefined();
    }

    expect(composed().agents.list).toEqual([]);
    expect(getAgentToolConfig("main")).toMatchObject({ group: "main", deny: ["exec"] });
    expect(getAgentToolConfig("coordinator")).toMatchObject({ group: "coordinator", deny: ["exec"] });
    expect(readAgentProfileRow("main")).toBeUndefined();
    expect(readAgentProfileRow("coordinator")).toBeUndefined();
  });
});

describe("an agent created over a workspace an earlier agent of its id left", () => {
  it("has the prompt-config.json it finds there put through the boot's pass, so a retired name is not inherited", async () => {
    const retired = DEPRECATED_FORCE_LOADED_SKILLS[0]!;
    expect(await create({ agentId: "pen" })).toMatchObject({ created: true });
    const workspace = entryOf("pen").workspace as string;
    const left = (await readPromptConfig(workspace))!;
    await teardownAgentRegistration({ agentId: "pen", agentEntry: entryOf("pen") });
    clearConfigSnapshotCache();
    invalidateAgentProfileFactsCache();
    fs.mkdirSync(workspace, { recursive: true });
    const file = path.join(workspace, "prompt-config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ ...left, skills: { forceLoaded: [retired, "a-skill-of-its-own"], hinted: [] } }),
    );

    // Without a profile, creation keeps the file it finds.
    expect(await create({ agentId: "pen" })).toMatchObject({ created: true });

    expect(JSON.parse(fs.readFileSync(file, "utf-8")).skills.forceLoaded).toEqual(["a-skill-of-its-own"]);
  });
});

describe("a deleted agent that had a permission mode and always-allowed commands of its own", () => {
  it("takes them with it: a new agent of the id follows the site's mode and is always allowed nothing", async () => {
    // exec-approvals.json keys both by the agent's id, and no delete wrote
    // that file: the next agent of the id ran under the old one's mode.
    expect(await create({ agentId: "wren" })).toMatchObject({ created: true });
    expect(await create({ agentId: "kept" })).toMatchObject({ created: true });
    const allow = (pattern: string) => ({ id: `id-${pattern}`, pattern });
    saveExecApprovals({
      version: 1,
      defaults: { mode: "conservative" },
      agents: {
        wren: { mode: "everything", allowlist: [allow("/usr/bin/rg"), allow("/usr/bin/jq")] },
        kept: { mode: "most-things", allowlist: [allow("/usr/bin/pandoc")] },
      },
    });
    const modeOf = (agentId: string) => resolveExecPermissionMode(loadExecApprovals(), agentId);
    const alwaysAllowed = (agentId: string) =>
      resolveExecApprovalsFromFile({ file: loadExecApprovals(), agentId }).allowlist.map((entry) => entry.pattern);
    // THE CONTROL: the stored mode and list are what the agent resolves to.
    expect(modeOf("wren")).toEqual({ mode: "everything", source: "agent" });
    expect(alwaysAllowed("wren")).toEqual(["/usr/bin/rg", "/usr/bin/jq"]);

    const report = await teardownAgentRegistration({ agentId: "wren", agentEntry: entryOf("wren") });
    expect(report.steps.find((step) => step.step === "stored_exec_approvals")).toEqual({
      step: "stored_exec_approvals",
      ok: true,
      note: "removed",
    });
    clearConfigSnapshotCache();
    invalidateAgentProfileFactsCache();

    expect(await create({ agentId: "wren" })).toMatchObject({ created: true });
    expect(modeOf("wren")).toEqual({ mode: "conservative", source: "site" });
    expect(alwaysAllowed("wren")).toEqual([]);
    expect(modeOf("kept")).toEqual({ mode: "most-things", source: "agent" });
    expect(alwaysAllowed("kept")).toEqual(["/usr/bin/pandoc"]);
  });
});

describe("a creation on an instance whose plugin-state.json cannot be parsed", () => {
  it("still makes the agent, and leaves the file as it found it: no write to that file stops a creation", async () => {
    // The file's owner refuses every write to a file it cannot parse. The
    // owner, the title and the tool override were already allowed to fail;
    // the preload list, a second copy of what profile.json holds, was not,
    // so every creation on such an instance failed and was rolled back.
    const statePath = playerOneStatePath(PLUGIN_STATE_BASENAME);
    const broken = '{"toolConfig":{"left-long-ago":{"group":"wor';
    fs.writeFileSync(statePath, broken);

    expect(await create({ agentId: "atlas" })).toMatchObject({ created: true, agentId: "atlas" });
    const withEverything = await create({
      agentId: "nova",
      profile: "worker",
      title: "Coder",
      ownerAgentId: "boss",
      tools: { deny: ["exec"] },
    });

    expect(withEverything).toMatchObject({ created: true, agentId: "nova", profile: "worker" });
    // The one thing a later boot would decide differently is said.
    expect(withEverything.profileNotes).toEqual([expect.stringMatching(/tool override could not be stored/u)]);
    for (const agentId of ["atlas", "nova"]) {
      expect(entryOf(agentId).id).toBe(agentId);
      // The list is where it is read from.
      expect(readAgentProfile(agentId)?.preloadSkills?.length).toBeGreaterThan(0);
    }
    expect(fs.readFileSync(statePath, "utf-8")).toBe(broken);
  });
});

describe("the profile a creating agent may choose", () => {
  it("is a lean one: main and coordinator are the operator's to create, and nothing is made", async () => {
    for (const profile of ["main", "coordinator"]) {
      const refused = await create({ agentId: "nope", profile });
      expect(refused.error, profile).toBe("profile_operator_creates");
      expect(refused.message, profile).toContain("the operator creates");
      expect(refused.created, profile).toBeUndefined();
    }
    expect(composed().agents.list.some((agent) => agent.id === "nope")).toBe(false);
    expect(getAgentToolConfig("nope")).toBeNull();
    expect(readAgentProfileRow("nope")).toBeUndefined();
  });

  it("is refused before anything is made when it is not one, or when tools would be added", async () => {
    for (const params of [
      { profile: "Worker" },
      { profile: "Coding" },
      { profile: "coding", sandbox: true },
      { profile: "coding", tools: { alsoAllow: ["ui_show"] } },
      { profile: "engram" },
      { profile: "sandbox" },
      { profile: "public" },
      { profile: "worker", tools: { alsoAllow: ["exec"] } },
      { profile: "worker", tools: { deny: ["group:fs"] } },
      { tools: { deny: ["exec"] } },
    ]) {
      const created = await create({ agentId: "nope", ...params });
      expect(created.error, JSON.stringify(params)).toBeDefined();
      expect(created.created, JSON.stringify(params)).toBeUndefined();
    }
    expect(composed().agents.list.some((agent) => agent.id === "nope")).toBe(false);
    expect(getAgentToolConfig("nope")).toBeNull();
  });
});

describe("an agent created with the coding profile", () => {
  const CODING_NANO = [
    "nano-agent-security",
    "nano-boundaries",
    "nano-context-notices",
    "nano-guard",
    "nano-pins",
    "nano-skill-loading",
    "nano-tool-list",
  ];
  // Sorted, as `carried` and a turn's names are.
  const CODING_SKILLS = ["coding-best-practices", ...CODING_NANO];
  const CODING_LOADED_TOOLS = ["context_search", "tools_load", "skills_load", "read", "edit", "write", "exec"];
  const assets = fileURLToPath(new URL("../../runtime/assets", import.meta.url));

  /** What a turn of the agent is built from that its profile decides, beside `carried`. */
  async function carriedPrompt(agentId: string) {
    const workspace = entryOf(agentId).workspace as string;
    const promptConfig = await readPromptConfig(workspace);
    return {
      storedSkills: promptConfig?.skills,
      storedTools: promptConfig?.tools,
      loadedTools: getEffectiveToolsConfig(promptConfig!, agentId, false),
      blocks: resolveAgentPromptBlocks(agentId),
      role: fs.readFileSync(path.join(workspace, "ROLE.md"), "utf-8"),
    };
  }

  /** The shipped skills a turn here force-loads, where the boot's sync puts them. */
  function installShippedSkills() {
    const install = (from: string, to: string, name: string) => {
      fs.mkdirSync(playerOneConfigHomePath(to, name), { recursive: true });
      fs.copyFileSync(path.join(assets, from, name, "SKILL.md"), playerOneConfigHomePath(to, name, "SKILL.md"));
    };
    for (const name of fs.readdirSync(path.join(assets, "skill-data")).filter((dir) => dir.startsWith("nano-"))) {
      install("skill-data", "skill-data", name);
    }
    install("skills", "skills", "channel-webchat");
    install("skills", "skills", "coding-best-practices");
  }

  /** The skills in the prompt of a turn somebody typed into the agent's web chat. */
  async function skillsOfAWebChatTurn(agentId: string): Promise<string[]> {
    const workspace = entryOf(agentId).workspace as string;
    const sections = await buildSkillSections({
      promptConfig: (await readPromptConfig(workspace))!,
      agentId,
      sessionKey: `agent:${agentId}:aa:typed-by-a-person`,
      workspaceDir: workspace,
      promptSource: "webchat",
      gatewayChannel: undefined,
      event: { prompt: "Hello" },
      pendingLargeUploads: [],
      // As the prompt builder passes it (prompt/builder-hook.ts).
      channelSkills: resolveAgentPromptBlocks(agentId).channelSkills,
    });
    return sections.forceLoadedNames.toSorted();
  }

  it("carries exactly the profile's skills, tools and blocks, and a restart changes none of it", async () => {
    const created = await create({ agentId: "kit", profile: "coding", tools: { deny: ["audio_say"] } });
    const denied = [...WEB_INTERFACE_TOOLS, "audio_say", "teammate"].toSorted();
    expect(created).toMatchObject({
      created: true,
      agentId: "kit",
      profile: "coding",
      tools: { group: "worker", deny: denied, alsoAllow: ["teammate_send"] },
    });
    expect(created.profileNotes).toBeUndefined();

    const before = { ...(await carried("kit")), ...(await carriedPrompt("kit")) };
    // Skills: the seven nano skills and the craft rules, the whole list, with nothing hinted and nothing stored.
    expect(before.forceLoaded).toEqual(CODING_SKILLS);
    expect(before.hinted).toEqual([]);
    expect(before.storedSkills).toEqual({ forceLoaded: [], hinted: [] });
    expect(before.storedTools).toEqual({ forceLoaded: [], hinted: [] });
    // Tools: the worker's group less the web-interface tools and the creator's
    // deny, with `teammate_send` in place of `teammate`; the loaders and the
    // file and shell tools from the first call, and the rest loadable.
    expect(before.stored).toMatchObject({ group: "worker", alsoAllow: ["teammate_send"], deny: denied });
    expect(before.policy).toEqual(before.resolved);
    expect(before.policy).toEqual(resolveTools("worker", { alsoAllow: ["teammate_send"], deny: denied }));
    for (const name of denied) {
      expect(before.allowlist, name).not.toContain(name);
    }
    expect(before.loadedTools).toEqual({ forceLoaded: CODING_LOADED_TOOLS, hinted: [] });
    expect(before.allowlist).toEqual(
      expect.arrayContaining([...CODING_LOADED_TOOLS, "teammate_send", "task_complete"]),
    );
    // Blocks: no cards guidance, toolsets table, operator card or chat-surface skill.
    expect(before.blocks).toEqual({
      cards: false,
      toolsetsTable: false,
      operatorCard: false,
      channelSkills: false,
      instructionFiles: true,
    });
    // Its role, since its creator wrote none.
    expect(before.role).toBe(fs.readFileSync(path.join(assets, "workspace-templates/roles/coding.md"), "utf-8"));
    expect(before.role).toContain("`AGENTS.md` and `CLAUDE.md`");
    expect(before.row).toEqual({ agentId: "kit", profile: "coding", provenance: "chosen" });
    expect(before.profile).toBe("coding");

    await restart();
    const after = { ...(await carried("kit")), ...(await carriedPrompt("kit")) };
    expect({ ...after, stored: { ...after.stored, updatedAt: 0 } }).toEqual({
      ...before,
      stored: { ...before.stored, updatedAt: 0 },
    });
  });

  /** The tools a turn of the agent declares, on a model that takes the deferred list. */
  async function toolsOfATurn(agentId: string) {
    const entry = entryOf(agentId);
    const visibility = resolveToolVisibilityFromInputs({
      agentId,
      isSandbox: false,
      effective: getEffectiveToolsConfig(
        (await readPromptConfig(entry.workspace)) ?? getDefaultConfig(agentId === "main" ? "main" : "worker"),
        agentId,
        false,
      ),
      allowlist: readAgentToolAllowlistSync(agentId),
      toolPolicy: entry.tools,
      loadedTools: [],
      registryTools: listTools(),
      modeForcedTools: [],
      supportsDeferredToolUniverse: true,
      senderIsOwner: true,
    });
    const names = (tier: Array<{ name: string }>) => tier.map((tool) => tool.name);
    return {
      loaded: names(visibility.forceLoaded),
      deferred: names(visibility.deferred),
      // What the run keeps for the agent whatever its policy says (pi-tools).
      floor: requiredRuntimeToolNames(composed() as never, agentId, false),
    };
  }

  // Frank, 2026-11-11: a coder answers and reports, and starts no chat, so it
  // holds the send-only form in place of `teammate`, deferred like the rest.
  // `teammate` is on the floor a deny cannot reach, so the floor has to yield
  // to this one policy for the agent to lose it, and to no other agent's; the
  // send-only form takes its place there, so no allowlist leaves it neither.
  it("has teammate_send and not teammate, deferred, at creation and after a restart; no other agent's tools change", async () => {
    // A booted instance: main has its group's policy before anything is created.
    await restart();
    expect(await create({ agentId: "kit", profile: "coding" })).toMatchObject({
      created: true,
      tools: { alsoAllow: ["teammate_send"], deny: expect.arrayContaining(["teammate"]) },
    });
    expect(await create({ agentId: "plain" })).toMatchObject({ created: true });
    expect(await create({ agentId: "lean", profile: "worker" })).toMatchObject({ created: true });

    const check = async (boot: string) => {
      const kit = { ...(await carried("kit")), ...(await toolsOfATurn("kit")) };
      expect(kit.stored, boot).toMatchObject({ group: "worker", alsoAllow: ["teammate_send"] });
      expect(kit.stored?.deny, boot).toContain("teammate");
      expect(kit.policy.alsoAllow, boot).toContain("teammate_send");
      expect(kit.policy.alsoAllow, boot).not.toContain("teammate");
      expect(kit.allowlist, boot).toContain("teammate_send");
      expect(kit.allowlist, boot).not.toContain("teammate");
      expect(kit.floor, boot).toEqual(["tools_load", "operator_notify", "teammate_send"]);
      expect(kit.loaded, boot).toEqual(CODING_LOADED_TOOLS);
      expect(kit.deferred, boot).toContain("teammate_send");
      expect(kit.deferred, boot).not.toContain("teammate");

      // An agent created without a profile, one created as a worker, and
      // main hold both, as their groups do (each session takes one:
      // team-chat/reply-tool.ts), with `teammate` on the floor as ever.
      for (const id of ["plain", "lean", "main"]) {
        const policy = entryOf(id).tools as { alsoAllow?: string[]; deny?: string[] };
        const allowlist = [...(readAgentToolAllowlistSync(id) ?? [])];
        const turn = await toolsOfATurn(id);
        expect(allowlist, `${boot} ${id}`).toEqual(expect.arrayContaining(["teammate", "teammate_send"]));
        expect(turn.floor, `${boot} ${id}`).toEqual(["tools_load", "operator_notify", "teammate"]);
        expect(turn.deferred, `${boot} ${id}`).toEqual(expect.arrayContaining(["teammate", "teammate_send"]));
        expect(policy.alsoAllow ?? [], `${boot} ${id}`).toContain("teammate_send");
        expect(policy.deny ?? [], `${boot} ${id}`).not.toContain("teammate_send");
      }
      expect(entryOf("main").tools, boot).toEqual(resolveTools("main"));
    };
    await check("at creation");
    await restart();
    await check("after a restart");
    // The sweep rebuilt the two workers' policies as their group's, with nothing added.
    expect(entryOf("plain").tools).toEqual(resolveTools("worker"));
    expect(entryOf("lean").tools).toEqual(resolveTools("worker"));
  });

  it("gains no channel skill and none of the shared nano layer when a person types into its chat", async () => {
    installShippedSkills();
    expect(await create({ agentId: "kit", profile: "coding" })).toMatchObject({ created: true });
    expect(await create({ agentId: "plain" })).toMatchObject({ created: true });

    const check = async () => {
      expect(await skillsOfAWebChatTurn("kit")).toEqual(CODING_SKILLS);
      // Control: the same turn of an ordinary agent loads the web chat's skill
      // and the whole baseline, so the list above is not an empty render, and
      // not the coding craft rules.
      const plain = await skillsOfAWebChatTurn("plain");
      expect(plain).toEqual(expect.arrayContaining(["channel-webchat", "nano-loop", ...CODING_NANO]));
      expect(plain).not.toContain("coding-best-practices");
    };
    await check();
    await restart();
    await check();
  });

  it("starts from the profile's own lists whatever an earlier agent of its id stored", async () => {
    // A prompt-config.json left in the workspace by an agent that is gone.
    expect(await create({ agentId: "kit" })).toMatchObject({ created: true });
    const workspace = entryOf("kit").workspace as string;
    const left = (await readPromptConfig(workspace))!;
    await teardownAgentRegistration({ agentId: "kit", agentEntry: entryOf("kit") });
    clearConfigSnapshotCache();
    invalidateAgentProfileFactsCache();
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "prompt-config.json"),
      JSON.stringify({
        ...left,
        skills: { forceLoaded: ["job-worker-code"], hinted: ["laws-of-ux"] },
        tools: { forceLoaded: ["read"], hinted: ["timer"] },
      }),
    );

    expect(await create({ agentId: "kit", profile: "coding" })).toMatchObject({ created: true });
    const kit = { ...(await carried("kit")), ...(await carriedPrompt("kit")) };
    expect(kit.forceLoaded).toEqual(CODING_SKILLS);
    expect(kit.hinted).toEqual([]);
    expect(kit.loadedTools).toEqual({ forceLoaded: CODING_LOADED_TOOLS, hinted: [] });
  });

  /** Creates and deletes an agent, then leaves a role and two other files in the workspace that was kept. */
  async function workspaceLeftBy(agentId: string): Promise<string> {
    expect(await create({ agentId })).toMatchObject({ created: true });
    const workspace = entryOf(agentId).workspace as string;
    await teardownAgentRegistration({ agentId, agentEntry: entryOf(agentId) });
    clearConfigSnapshotCache();
    invalidateAgentProfileFactsCache();
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "ROLE.md"), "# Role\n\nYou write the newsletter.\n");
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "The writer's own notes.\n");
    fs.writeFileSync(path.join(workspace, "drafts.md"), "Issue 12.\n");
    return workspace;
  }

  it("has the coding role, not the ROLE.md an earlier agent of its id left, and keeps the workspace's other files", async () => {
    const workspace = await workspaceLeftBy("kit");

    const created = await create({ agentId: "kit", profile: "coding" });
    expect(created).toMatchObject({ created: true, profile: "coding" });
    expect(fs.readFileSync(path.join(workspace, "ROLE.md"), "utf-8")).toBe(
      fs.readFileSync(path.join(assets, "workspace-templates/roles/coding.md"), "utf-8"),
    );
    // The result names the file it wrote over, and no file it kept.
    expect(created.filesWritten).toContain("ROLE.md");
    expect(created.filesWritten).not.toContain("AGENTS.md");
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf-8")).toBe("The writer's own notes.\n");
    expect(fs.readFileSync(path.join(workspace, "drafts.md"), "utf-8")).toBe("Issue 12.\n");
  });

  it("is the only creation that replaces a kept ROLE.md: a worker profile has no role of its own, and no profile is as before", async () => {
    for (const [agentId, profile] of [["pen", "worker"], ["ink", undefined]] as const) {
      const workspace = await workspaceLeftBy(agentId);
      const created = await create({ agentId, ...(profile ? { profile } : {}) });
      expect(created, agentId).toMatchObject({ created: true });
      expect(created.filesWritten, agentId).not.toContain("ROLE.md");
      expect(fs.readFileSync(path.join(workspace, "ROLE.md"), "utf-8"), agentId).toBe(
        "# Role\n\nYou write the newsletter.\n",
      );
    }
  });

  it("takes coding as its domain when its creator names none, and any other creation still needs one", async () => {
    const tool = createAgentCreateTool();
    const call = async (params: Record<string, unknown>) =>
      JSON.parse(((await tool.execute("call", params)) as { content: Array<{ text: string }> }).content[0]!.text);

    expect(await call({ agentId: "kit", name: "Kit", profile: "coding" })).toMatchObject({
      created: true,
      profile: "coding",
    });
    expect(readAgentProfile("kit")?.domain).toBe("coding");
    // A domain the creator names is the agent's.
    expect(await call({ agentId: "kat", name: "Kat", profile: "coding", domain: "code" })).toMatchObject({
      created: true,
    });
    expect(readAgentProfile("kat")?.domain).toBe("code");

    for (const params of [
      { agentId: "pen", name: "Pen" },
      { agentId: "ink", name: "Ink", profile: "worker" },
      { agentId: "dot", name: "Dot", domain: "  " },
    ]) {
      const refused = await call(params);
      expect(refused.error, params.agentId).toBe("domain_required");
      expect(composed().agents.list.some((agent) => agent.id === params.agentId)).toBe(false);
    }
  });

  it("is not a jailed agent's: coding with sandbox is refused and nothing is made", async () => {
    const refused = await create({ agentId: "nope", profile: "coding", sandbox: true });
    expect(refused.error).toBe("sandbox_profile_is_public");
    expect(refused.created).toBeUndefined();
    expect(composed().agents.list.some((agent) => agent.id === "nope")).toBe(false);
    expect(readAgentProfileRow("nope")).toBeUndefined();
  });
});

// Plan `harness-agents`, part 2: a harness agent made through agent_create
// carries the harness profile, its row of agent_harness and a home with its
// AGENTS.md, and keeps them across a restart.
describe("an agent made with a harness block", () => {
  async function createAs(creator: Parameters<typeof createAgentCreateTool>[0], params: Record<string, unknown>) {
    const result = await createAgentCreateTool(creator).execute("call", { name: params.agentId, ...params });
    return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);
  }

  it("by the operator is a harness agent: profile, harness row, tools and home, kept by a restart", async () => {
    const made = await createAs(
      { creator: { kind: "operator" } },
      // Claude Code has a read-only setting; Codex has none since lane F's findings.
      { agentId: "robin", name: "Robin", harness: { name: "claude", readOnly: true } },
    );
    expect(made).toMatchObject({ created: true, profile: "harness", harness: { harness: "claude", readOnly: true } });
    const entry = entryOf("robin");
    for (const name of HARNESS_WITHOUT_TOOLS) {
      expect(entry.tools.alsoAllow ?? [], name).not.toContain(name);
    }
    expect(readAgentProfileRow("robin")).toMatchObject({ profile: "harness", provenance: "chosen" });
    expect(getAgentHarness("robin")).toMatchObject({ harness: "claude", readOnly: true, account: "arc", reach: "folder" });
    expect(fs.readFileSync(path.join(entry.workspace, "AGENTS.md"), "utf8")).toBe(DEFAULT_HARNESS_INSTRUCTIONS);
    expect(fs.existsSync(path.join(entry.workspace, "prompt-config.json"))).toBe(false);

    await restart();

    expect(readAgentProfileRow("robin")).toMatchObject({ profile: "harness", provenance: "chosen" });
    expect(getAgentHarness("robin")).toMatchObject({ harness: "claude", readOnly: true });
    for (const name of HARNESS_WITHOUT_TOOLS) {
      expect(entryOf("robin").tools.alsoAllow ?? [], name).not.toContain(name);
    }
  });

  // Frank, 22 Nov 2026: the default description says what the harness is, not the generic line every agent gets.
  it("is described by its harness when its creator gives no description, and by its creator's words when they do", async () => {
    const operator = { creator: { kind: "operator" } } as const;
    await createAs(operator, { agentId: "robin", name: "Robin", harness: { name: "claude" } });
    await createAs(operator, { agentId: "kite", name: "Kite", harness: { name: "kimi", account: "own" } });
    await createAs(operator, {
      agentId: "pia",
      name: "Pia",
      strengths: "Reviews pull requests for the payments team.",
      harness: { name: "claude" },
    });
    await createAs(operator, { agentId: "scout", name: "Scout", domain: "research" });

    expect(readAgentProfile("robin")?.strengths).toBe(harnessDefinition("claude").description);
    expect(readAgentProfile("kite")?.strengths).toBe(harnessDefinition("kimi").description);
    expect(readAgentProfile("pia")?.strengths).toBe("Reviews pull requests for the payments team.");
    // An ordinary agent keeps the generic line.
    expect(readAgentProfile("scout")?.strengths).toBe(genericProfileStrengths("research"));
  });

  // Frank, 21 Nov 2026: "make an avatar from the template avatar (the logo) as normal - so each has their own".
  it("has a picture of its own, made from its harness's logo, as the platform's choice anyone may change", async () => {
    const operator = { creator: { kind: "operator" as const } };
    await createAs(operator, { agentId: "robin", name: "Robin", harness: { name: "claude" } });
    await createAs(operator, { agentId: "kite", name: "Kite", harness: { name: "kimi", account: "own" } });
    await createAs(operator, { agentId: "otto", name: "Otto", harness: { name: "opencode", account: "own" } });
    const card = (agentId: string) => getContact(readAgentCardName(agentId)?.contactId ?? "");
    const digests: string[] = [];

    for (const [agentId, harness] of [["robin", "claude"], ["kite", "kimi"]] as const) {
      const source = await readHarnessPictureSource(harness);
      digests.push(source.ok ? source.digest : "");
      expect(readAgentCardName(agentId)?.avatarRef, `${agentId} has no picture`).toMatch(/^\/__avatars__\/shared\//);
      expect(card(agentId)?.avatarSource).toBe("platform");
      expect(agentCardPictureDigestOf(card(agentId)?.metadata)).toBe(digests.at(-1));
    }
    // OpenCode has no logo: its agent starts with the face any new agent gets.
    expect(readAgentCardName("otto")?.avatarRef).toMatch(/^\/__avatars__\/shared\//);
    expect(digests).not.toContain(agentCardPictureDigestOf(card("otto")?.metadata));
  });

  // Hostile: an agent creator with no session and no turn to judge is refused.
  it("by an agent with no session to judge makes nothing", async () => {
    expect(await createAs({}, { agentId: "quill", name: "Quill", harness: { name: "claude" } })).toMatchObject({
      error: "harness_creator_forbidden",
    });
    expect(composed().agents.list.some((agent) => agent.id === "quill")).toBe(false);
  });

  it("under a harness's own name is refused: those are Arc's", async () => {
    expect(
      await createAs({ creator: { kind: "operator" } }, { agentId: "codex", name: "Codex", harness: { name: "codex" } }),
    ).toMatchObject({ error: "reserved_id" });
  });
});
