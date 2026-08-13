import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getStateDir, setStateDir } from "../../plugin/src/openclaw-paths.js";

// agent_profile_update — the sanctioned capability-profile write path
// (routing card: strengths / description / capabilities / antiPatterns /
// searchKeywords). Contract under test:
//   - merge semantics: only passed fields change; everything else survives
//   - searchKeywordsFromTemplate copies a real pack's aliases verbatim
//   - searchKeywords + searchKeywordsFromTemplate together → error
//   - unknown agent / unknown template / empty update → typed errors
//   - the runtime-only `model` pin is NEVER written to profile.json
//   - `previous` in the response carries the old values for verification

let stateDir: string;
let previousResolvedStateDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-profile-update-"));
  previousResolvedStateDir = getStateDir();
  setStateDir(stateDir);
  for (const k of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "OPENCLAW_AGENT_FILES"]) savedEnv[k] = process.env[k];
  process.env.OPENCLAW_STATE_DIR = stateDir;
  delete process.env.OPENCLAW_CONFIG_PATH;
  process.env.OPENCLAW_AGENT_FILES = "only";
  fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{}\n");
});

afterAll(async () => {
  const { clearAgentProfileCache } = await import(
    "../../easyclaw/src/agents/agent-registry.js"
  );
  clearAgentProfileCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setStateDir(previousResolvedStateDir);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function setup() {
  const { getAgentProfile } = await import("../../plugin/src/agent-registry.js");
  const { clearAgentProfileCache } = await import(
    "../../easyclaw/src/agents/agent-registry.js"
  );
  const { createAgentProfileUpdateTool } = await import("../../plugin/src/tools/agent-profile-update.js");
  const registerTestAgent = (profile: { agentId: string } & Record<string, unknown>) => {
    const agentDir = path.join(stateDir, "agents", profile.agentId);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: { id: profile.agentId } })}\n`,
    );
    // profile.json IS the registry now; there is nothing to register in memory.
    fs.writeFileSync(path.join(agentDir, "profile.json"), `${JSON.stringify(profile)}\n`);
    clearAgentProfileCache(profile.agentId);
  };
  return {
    registerAgent: registerTestAgent,
    getAgentProfile,
    tool: createAgentProfileUpdateTool(),
  };
}

const parse = (r: any) => JSON.parse(r.content[0].text);

describe("agent_profile_update", () => {
  it("merges: only passed fields change, the rest survives", async () => {
    const { registerAgent, getAgentProfile, tool } = await setup();
    registerAgent({
      agentId: "marco-test", name: "Marco", domain: "travel", role: "worker",
      capabilities: ["travel-specialist"], strengths: "Plans trips.", antiPatterns: ["x"],
      preloadSkills: ["job-worker-travel"], emoji: "✈️",
    } as any);

    const res = parse(await tool.execute("t", { agentId: "marco-test", searchKeywords: ["vacation", "airfare"] }));
    expect(res.updated).toBe(true);
    expect(res.changed).toEqual(["searchKeywords"]);
    expect(res.previous.searchKeywords).toBeUndefined();

    const p = getAgentProfile("marco-test") as any;
    expect(p.searchKeywords).toEqual(["vacation", "airfare"]);
    expect(p.strengths).toBe("Plans trips.");
    expect(p.emoji).toBe("✈️");
    expect(p.preloadSkills).toEqual(["job-worker-travel"]);

    const disk = JSON.parse(fs.readFileSync(path.join(stateDir, "agents", "marco-test", "profile.json"), "utf-8"));
    expect(disk.searchKeywords).toEqual(["vacation", "airfare"]);
    expect(disk.emoji).toBe("✈️");
  });

  it("copies a real pack's aliases verbatim via searchKeywordsFromTemplate", async () => {
    const { registerAgent, getAgentProfile, tool } = await setup();
    registerAgent({
      agentId: "trav-2", name: "Trav", domain: "travel", role: "worker",
      capabilities: [], strengths: "s", antiPatterns: [],
    } as any);

    const res = parse(await tool.execute("t", { agentId: "trav-2", searchKeywordsFromTemplate: "travel-agent" }));
    expect(res.updated).toBe(true);
    expect(res.searchKeywordsCopiedFrom).toBe("travel-agent");
    const p = getAgentProfile("trav-2") as any;
    expect(p.searchKeywords.length).toBeGreaterThan(3);
    expect(p.searchKeywords).toContain("trip planning");
  });

  it("rejects both alias params together, unknown agents, unknown templates, and empty updates", async () => {
    const { registerAgent, tool } = await setup();
    registerAgent({ agentId: "e-1", name: "E", domain: "general", role: "worker", capabilities: [], strengths: "s", antiPatterns: [] } as any);

    expect(parse(await tool.execute("t", { agentId: "e-1", searchKeywords: ["a"], searchKeywordsFromTemplate: "travel-agent" })).error).toBe("conflicting_params");
    expect(parse(await tool.execute("t", { agentId: "nope" , strengths: "x" })).error).toBe("not_found");
    expect(parse(await tool.execute("t", { agentId: "e-1", searchKeywordsFromTemplate: "no-such-pack" })).error).toBe("template_not_found");
    expect(parse(await tool.execute("t", { agentId: "e-1" })).error).toBe("nothing_to_update");
  });

  it("never persists the runtime-only model pin", async () => {
    const { registerAgent, tool } = await setup();
    registerAgent({
      agentId: "pinned", name: "P", domain: "general", role: "worker",
      capabilities: [], strengths: "s", antiPatterns: [], model: "some-runtime-pin",
    } as any);

    const res = parse(await tool.execute("t", { agentId: "pinned", strengths: "new strengths" }));
    expect(res.updated).toBe(true);
    const disk = JSON.parse(fs.readFileSync(path.join(stateDir, "agents", "pinned", "profile.json"), "utf-8"));
    expect(disk.strengths).toBe("new strengths");
    expect(disk.model).toBeUndefined();
  });

  it("refuses to mutate the reserved Engram profile", async () => {
    const { getAgentProfile, tool } = await setup();
    const before = getAgentProfile("engram");

    const res = parse(await tool.execute("t", {
      agentId: "engram",
      strengths: "Do unrelated operator work",
    }));

    expect(res).toMatchObject({ updated: false, error: "protected_system_agent" });
    expect(getAgentProfile("engram")).toEqual(before);
    expect(fs.existsSync(path.join(stateDir, "agents", "engram", "profile.json"))).toBe(false);
  });
});
