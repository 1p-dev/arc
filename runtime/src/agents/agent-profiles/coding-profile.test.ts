import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import {
  ROLE_FORCE_DEFAULTS,
  buildForgedSkillsConfig,
  getAgentDefaultTools,
  getCacheSharedSkillNames,
  getDefaultConfig,
  getDefaultForceLoadedSkills,
  getDefaultForceLoadedTools,
  getEffectiveSkillsConfig,
  getEffectiveToolsConfig,
  type PromptConfig,
} from "../prompt-config/config.js";
import { listGroups, resolveTools } from "../tools/policy/agent-groups.js";
import { planProfiledCreation, profileRoleText, profiledToolPolicy } from "./creation.js";
import { NANO_BASELINE, SECURITY } from "./layers.js";
import { exactAgentProfile } from "./row.js";
import { deleteAgentProfileRow, recordChosenAgentProfile, writeGuessedAgentProfiles } from "./store.js";
import { AGENT_PROFILE_IDS, AGENT_PROFILES } from "./table.js";
import { WORKER_KIND_IDS, workerKindForceLoadedSkills } from "./worker-kinds.js";

/**
 * The coding profile: background coding work with almost no base prompt
 * (private-repo/1p/plans/agent-profiles/PLAN.md, "The coding profile").
 *
 * Its contents are the owner's ruling of 2026-11-10, so they are spelled out
 * here and not read back off the table: "It has almost no base prompt and
 * simply does coding work. It carries no major tools or skills and nothing of
 * the web interface." And it is the first exact profile: an agent it was
 * chosen for takes its skills and loaded tools from its row, with nothing of
 * the shared nano layer added back. On 2026-11-13 Frank added the craft rules
 * every coder starts from, which an operator may take off or replace.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const asset = (...parts: string[]) => path.resolve(here, "../../../assets", ...parts);

const CODING_NANO = [
  "nano-guard",
  "nano-agent-security",
  "nano-boundaries",
  "nano-tool-list",
  "nano-skill-loading",
  "nano-pins",
  "nano-context-notices",
];
const CODING_PRACTICES = "coding-best-practices";
const CODING_SKILLS = [...CODING_NANO, CODING_PRACTICES];
const CODING_LOADED_TOOLS = ["context_search", "tools_load", "skills_load", "read", "edit", "write", "exec"];
const WEB_INTERFACE_TOOLS = [
  "ui_show",
  "ui_update",
  "panels",
  "panel_command",
  "chat_folders",
  "chat_picture",
  "team_chat_display",
  "avatar_browse",
  "avatar_set",
];

const coding = AGENT_PROFILES.coding;
const worker = resolveTools("worker");

describe("the coding profile, as declared", () => {
  it("force-loads seven nano skills and the craft rules, the whole list, and hints none", () => {
    expect([...coding.forceLoadedSkills].toSorted()).toEqual(CODING_SKILLS.toSorted());
    expect(coding.hintedSkills).toEqual([]);
    // The nano skills are part of the layer every ordinary agent carries, in
    // that layer's order, so a coding agent carries none a worker does not;
    // the craft rules come after them.
    const shared = [...NANO_BASELINE, ...SECURITY];
    expect(coding.forceLoadedSkills).toEqual([
      ...shared.filter((name) => CODING_NANO.includes(name)),
      CODING_PRACTICES,
    ]);
    // And each still ships: a skill removed or renamed in the bundle fails here.
    for (const name of CODING_NANO) {
      expect(fs.existsSync(asset("skill-data", name, "SKILL.md")), name).toBe(true);
    }
    expect(fs.existsSync(asset("skills", CODING_PRACTICES, "SKILL.md"))).toBe(true);
  });

  // Frank, 2026-11-13: coders always read the craft rules before starting.
  it("shares the craft rules with the coder worker kind, and with no other profile or kind", () => {
    expect(workerKindForceLoadedSkills("coder")).toEqual(expect.arrayContaining(["job-worker-code", CODING_PRACTICES]));
    for (const id of AGENT_PROFILE_IDS.filter((profile) => profile !== "coding")) {
      expect(AGENT_PROFILES[id].forceLoadedSkills, id).not.toContain(CODING_PRACTICES);
    }
    for (const kind of WORKER_KIND_IDS.filter((id) => id !== "coder")) {
      expect(workerKindForceLoadedSkills(kind), kind).not.toContain(CODING_PRACTICES);
    }
  });

  it("loads the three loaders and read, edit, write and exec from the first call", () => {
    expect(coding.forceLoadedTools).toEqual(CODING_LOADED_TOOLS);
    expect(coding.hintedTools).toEqual([]);
  });

  it("is the worker's tool group without the web-interface tools, and no wider", () => {
    expect(coding.toolGroup).toBe("worker");
    expect([...(coding.withoutTools ?? [])].toSorted()).toEqual(WEB_INTERFACE_TOOLS.toSorted());
    // Each left-out tool is one the worker group gives, so leaving it out
    // takes something away, and none is a tool the profile loads.
    for (const name of WEB_INTERFACE_TOOLS) {
      expect(worker.alsoAllow, name).toContain(name);
      expect(CODING_LOADED_TOOLS, name).not.toContain(name);
    }
    const policy = profiledToolPolicy(planProfiledCreation({ profile: "coding", deny: [] }));
    expect(policy.profile).toBe(worker.profile);
    expect(policy.allow).toBeUndefined();
    // The group's tools less the web-interface ones and `teammate`, so that
    // `teammate_send`, the group's own since 2026-11-11, is held in its place.
    const left = [...WEB_INTERFACE_TOOLS, "teammate"];
    expect(policy.alsoAllow).toEqual(worker.alsoAllow!.filter((name) => !left.includes(name)).toSorted());
    expect(policy.alsoAllow).toContain("teammate_send");
    expect(policy.deny).toEqual(left.toSorted());
    // Everything else the group allows stays loadable, the four loaded tools among them.
    expect(policy.alsoAllow).toEqual(expect.arrayContaining(["edit", "exec", "read", "write", "todo"]));
  });

  // Frank, 2026-11-11: "the send-only form is fine .. coders aren't starting
  // sub tasks usually". The table declares the pair; creation stores it.
  it("holds teammate_send in place of teammate, both tools of its group", () => {
    expect(coding.inPlaceOf).toEqual({ teammate: "teammate_send" });
    expect(worker.alsoAllow).toContain("teammate");
    // Every agent's messaging tool by default since 2026-11-11, in each group that holds teammate.
    for (const { id: group } of listGroups()) {
      const { allow = [], alsoAllow = [] } = resolveTools(group);
      expect([...allow, ...alsoAllow].includes("teammate_send"), group).toBe(
        ["main", "coordinator", "worker"].includes(group),
      );
    }
    expect(planProfiledCreation({ profile: "coding", deny: [] }).toolConfig).toEqual({
      group: "worker",
      deny: [...WEB_INTERFACE_TOOLS, "teammate"].toSorted(),
      alsoAllow: ["teammate_send"],
    });
    // Loaded on demand, like the rest of its group.
    expect(CODING_LOADED_TOOLS).not.toContain("teammate_send");
    // No other profile holds a tool in place of another.
    for (const id of AGENT_PROFILE_IDS.filter((profile) => profile !== "coding")) {
      expect(AGENT_PROFILES[id].inPlaceOf, id).toBeUndefined();
    }
  });

  it("takes the creator's denied tools off as well", () => {
    expect(planProfiledCreation({ profile: "coding", deny: ["exec", "ui_show"] }).toolConfig).toEqual({
      group: "worker",
      deny: [...WEB_INTERFACE_TOOLS, "exec", "teammate"].toSorted(),
      alsoAllow: ["teammate_send"],
      // The type leaves this one out by itself, so that it was taken away as well is said apart.
      operatorDeny: ["ui_show"],
    });
  });

  it("makes no replacement its creator took away: the group's teammate stays, as the floor would keep it", () => {
    expect(planProfiledCreation({ profile: "coding", deny: ["teammate_send"] }).toolConfig).toEqual({
      group: "worker",
      deny: [...WEB_INTERFACE_TOOLS, "teammate_send"].toSorted(),
    });
  });

  it("leaves out the cards guidance, the toolsets table, the operator's card and the chat-surface skills", () => {
    expect(coding.blocks).toEqual({
      cards: false,
      toolsetsTable: false,
      operatorCard: false,
      channelSkills: false,
      instructionFiles: true,
    });
    expect(coding.promptConfig).toBe("active");
  });

  it("is an exact profile, beside only the harness profile, and no agent's id reaches its lists", () => {
    expect(AGENT_PROFILE_IDS.filter((id) => AGENT_PROFILES[id].exact)).toEqual(["coding", "harness"]);
    // An agent that happens to be called coding is an ordinary agent, and the
    // prefix every ordinary role shares is not cut down to the coding seven.
    expect(Object.keys(ROLE_FORCE_DEFAULTS)).not.toContain("coding");
    expect(getDefaultForceLoadedSkills("coding")).toEqual(getDefaultForceLoadedSkills("an-agent-no-role-names"));
    expect(getDefaultForceLoadedTools("coding")).toEqual(getDefaultForceLoadedTools("an-agent-no-role-names"));
    expect(getCacheSharedSkillNames().forceLoaded.has("nano-loop")).toBe(true);
  });

  it("gives its agent a short role that says to look for a repository's AGENTS.md and CLAUDE.md and follow them", () => {
    const role = profileRoleText("coding");
    expect(role).toBe(fs.readFileSync(asset("workspace-templates", "roles", "coding.md"), "utf8"));
    expect(role).toContain("`AGENTS.md`");
    expect(role).toContain("`CLAUDE.md`");
    expect(role).toContain("follow them");
    expect(role!.length).toBeLessThan(600);
    // No other profile has a role of its own, and nothing that is no profile has one.
    expect(profileRoleText("worker")).toBeUndefined();
    expect(profileRoleText("../../etc/passwd")).toBeUndefined();
    expect(profileRoleText(undefined)).toBeUndefined();
  });
});

describe("an agent the coding profile was chosen for", () => {
  let stateDir: string;
  const saved: Record<string, string | undefined> = {};
  const active = (): PromptConfig => getDefaultConfig("worker");
  const storing = (skills: string[], tools: string[] = []): PromptConfig => ({
    ...active(),
    skills: { forceLoaded: skills, hinted: [] },
    tools: { forceLoaded: tools, hinted: [] },
  });

  beforeEach(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-profile-"));
    for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
      saved[key] = process.env[key];
    }
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    closePlayerOneDb();
    await recordChosenAgentProfile({ agentId: "kit", profile: "coding" });
  });

  afterEach(() => {
    closePlayerOneDb();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("carries the profile's skills and no other: none of the shared nano layer comes back", () => {
    const skills = getEffectiveSkillsConfig(active(), "kit", false);
    expect(skills.forceLoaded).toEqual(coding.forceLoadedSkills);
    expect(skills.hinted).toEqual([]);
    // Control: the same config for an agent nobody chose a profile for is the whole baseline.
    const plain = getEffectiveSkillsConfig(active(), "pip", false);
    expect(plain.forceLoaded).toEqual(expect.arrayContaining(["nano-loop", "nano-delegate", "nano-saving-memory"]));
    expect(plain.forceLoaded.length).toBeGreaterThan(skills.forceLoaded.length + 8);
  });

  // Frank, 2026-11-13: "can agents turn it off if users want their own ones?"
  // A stored list is the operator's (the agent page's Skills, or the
  // prompt-config.json an agent edits for them): it replaces the profile's own
  // skills, as it replaces a role's for any agent, and the nano and security
  // skills stay whatever it says.
  it("takes a stored list in place of the profile's own skills, keeping its nano and security skills", () => {
    // The profile's nano and security skills, in its order.
    const nano = coding.forceLoadedSkills.filter((name) => name !== CODING_PRACTICES);
    expect(nano.toSorted()).toEqual(CODING_NANO.toSorted());
    // The craft rules taken off: the list the agent page saves after a remove.
    expect(getEffectiveSkillsConfig(storing(CODING_NANO), "kit", false).forceLoaded).toEqual(nano);
    // The operator's own rules in their place.
    expect(getEffectiveSkillsConfig(storing([...CODING_NANO, "house-rules"]), "kit", false).forceLoaded).toEqual([
      ...nano,
      "house-rules",
    ]);
    // A list that names none of the nano skills still carries them, and nothing more of the baseline.
    const stored = getEffectiveSkillsConfig(storing(["job-worker-code"]), "kit", false);
    expect(stored.forceLoaded).toEqual([...nano, "job-worker-code"]);
    expect(stored.forceLoaded).not.toContain("nano-loop");
    // The whole list kept is the whole list.
    expect(getEffectiveSkillsConfig(storing(CODING_SKILLS), "kit", false).forceLoaded).toEqual(
      coding.forceLoadedSkills,
    );
    // Control: the same stored list on an ordinary agent gets the whole layer merged back.
    expect(getEffectiveSkillsConfig(storing(["job-worker-code"]), "pip", false).forceLoaded).toEqual([
      ...NANO_BASELINE,
      ...SECURITY,
      "job-worker-code",
    ]);
  });

  it("loads the profile's tools from the first call, and a stored list replaces them as for any agent", () => {
    expect(getEffectiveToolsConfig(active(), "kit", false)).toEqual({ forceLoaded: CODING_LOADED_TOOLS, hinted: [] });
    expect(getAgentDefaultTools("kit").forceLoaded).toEqual(CODING_LOADED_TOOLS);
    expect(getEffectiveToolsConfig(storing([], ["read"]), "kit", false).forceLoaded).toEqual(["read"]);
    // Control: an agent nobody chose a profile for starts with the three loaders.
    expect(getEffectiveToolsConfig(active(), "pip", false).forceLoaded).toEqual([
      "context_search",
      "tools_load",
      "skills_load",
    ]);
  });

  it("is the jail's when the agent is jailed: the jail is read ahead of the row", () => {
    const jailed = getEffectiveSkillsConfig(active(), "kit", true);
    expect(jailed.forceLoaded).toEqual(getEffectiveSkillsConfig(active(), "pip", true).forceLoaded);
    expect(jailed.forceLoaded).toContain("sandbox-agent-core");
    expect(getEffectiveToolsConfig(active(), "kit", true)).toEqual(getEffectiveToolsConfig(active(), "pip", true));
  });

  it("is read from the agent's row, chosen or guessed: a worker's row and no row move nothing", async () => {
    const plain = getEffectiveSkillsConfig(active(), "pip", false);
    // Nothing an agent is worked out to be is coding, so no such guessed row is
    // written; the row decides all the same, whatever its provenance.
    await writeGuessedAgentProfiles({ guesses: [{ agentId: "pip", profile: "coding" }] });
    expect(exactAgentProfile("pip")).toBe(AGENT_PROFILES.coding);
    expect(getEffectiveSkillsConfig(active(), "pip", false)).toEqual(getEffectiveSkillsConfig(active(), "kit", false));

    deleteAgentProfileRow("pip");
    await recordChosenAgentProfile({ agentId: "pip", profile: "worker" });
    expect(exactAgentProfile("pip")).toBeUndefined();
    expect(getEffectiveSkillsConfig(active(), "pip", false)).toEqual(plain);
    expect(getEffectiveSkillsConfig(storing(["job-worker-code"]), "pip", false).forceLoaded).toContain("nano-loop");

    // The reserved system agents have no row's profile, whatever a row says.
    await recordChosenAgentProfile({ agentId: "passthrough", profile: "coding" });
    expect(exactAgentProfile("passthrough")).toBeUndefined();
  });

  it("falls back to the wider lists its id names, never to an error, while 1p.db cannot be read", () => {
    getPlayerOneDb().exec("DROP TABLE agent_profiles");
    expect(exactAgentProfile("kit")).toBeUndefined();
    expect(getEffectiveSkillsConfig(active(), "kit", false)).toEqual(getEffectiveSkillsConfig(active(), "pip", false));
  });
});

describe("a pack forged onto a coding agent", () => {
  it("stores the profile's own list with what the pack adds, and none of a role's defaults", () => {
    const forged = { agentId: "kit", domain: "code", forceLoaded: ["pack-skill"], hinted: ["pack-hint"] };
    // A stored list replaces the profile's own skills, so they are stored
    // beside the pack's, and the craft rules stay.
    expect(buildForgedSkillsConfig({ ...forged, profile: "coding" })).toEqual({
      forceLoaded: [...coding.forceLoadedSkills, "pack-skill"],
      hinted: ["pack-hint"],
    });
    // A pack that adds no skill stores none, so the profile's list is read from the row.
    expect(buildForgedSkillsConfig({ ...forged, forceLoaded: [], profile: "coding" }).forceLoaded).toEqual([]);
    // Control: without the profile, and with the worker profile, the role's stack is written.
    for (const profile of [undefined, "worker"]) {
      const written = buildForgedSkillsConfig({ ...forged, ...(profile ? { profile } : {}) });
      expect(written.forceLoaded, String(profile)).toEqual(expect.arrayContaining(["nano-loop", "pack-skill"]));
    }
  });
});
