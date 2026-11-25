import { afterEach, describe, expect, it } from "vitest";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { isKnownToolName } from "../tools/rpc.js";
import { parseCreationProfile } from "./choice.js";
import { planProfiledCreation } from "./creation.js";
import { HARNESS_OWN_TOOLS, HARNESS_TOOL_KERNEL, HARNESS_WITHOUT_TOOLS, WEB_INTERFACE_TOOLS } from "./layers.js";
import { agentProfileOfRow, exactAgentProfile } from "./row.js";
import { recordChosenAgentProfile } from "./store.js";
import { AGENT_PROFILES } from "./table.js";

/**
 * The harness profile (plan `harness-agents`, part 2): an agent whose chats run
 * on a coding harness carries nothing of Arc's own prompt, and its tool policy
 * is the worker's less what the harness does itself, which is what its session
 * MCP may serve. It is always a chosen row, never named by a creator as a
 * profile and never a guess.
 */

const harness = AGENT_PROFILES.harness;

afterEach(() => {
  closePlayerOneDb();
});

describe("the harness profile", () => {
  it("is exact, with every prompt block and skill off", () => {
    expect(harness.exact).toBe(true);
    expect(Object.values(harness.blocks)).toEqual([false, false, false, false, false]);
    expect([harness.forceLoadedSkills, harness.hintedSkills, harness.hintedTools]).toEqual([[], [], []]);
    expect(harness.inPlaceOf).toBeUndefined();
  });

  it("loads only its one messaging tool and save_memory from the start: its session MCP lists the rest on demand", () => {
    // Whichever of the pair its policy holds is listed; the session MCP serves one of them, never both. save_memory is
    // listed so a harness saves what it learned without a search first (arc skills redesign, 24 Nov 2026).
    expect(harness.forceLoadedTools).toEqual(["teammate", "teammate_send", "save_memory"]);
    expect(HARNESS_TOOL_KERNEL).toBe(harness.forceLoadedTools);
  });

  it("is the worker's tools less the web interface, what the harness does itself, and Arc's own starts and settings", () => {
    expect(harness.toolGroup).toBe("worker");
    expect(HARNESS_WITHOUT_TOOLS).toEqual(expect.arrayContaining([...WEB_INTERFACE_TOOLS, ...HARNESS_OWN_TOOLS]));
    expect(HARNESS_WITHOUT_TOOLS).toEqual(expect.arrayContaining(["sessions_spawn", "cron", "gateway", "site_admin"]));
    const plan = planProfiledCreation({ profile: "harness", deny: [] });
    expect(plan.toolConfig.group).toBe("worker");
    expect(plan.toolConfig.deny).toEqual(expect.arrayContaining(HARNESS_WITHOUT_TOOLS));
    // It takes part in work like any agent: it keeps teammate as well as teammate_send.
    expect(plan.toolConfig.deny).not.toContain("teammate");
    expect(plan.toolConfig.alsoAllow).toBeUndefined();
  });

  it("is not a profile a creator names: it comes with the harness block", () => {
    expect(parseCreationProfile({ profile: "harness" }, { isKnownTool: isKnownToolName })).toMatchObject({
      ok: false,
      error: "profile_comes_with_harness",
    });
  });

  it("is the profile of an agent whose row chose it, and an exact one", async () => {
    await recordChosenAgentProfile({ agentId: "robin", profile: "harness" });
    expect(agentProfileOfRow("robin")).toBe("harness");
    expect(exactAgentProfile("robin")).toBe(harness);
  });
});
