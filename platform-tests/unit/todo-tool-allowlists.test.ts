import { describe, expect, it } from "vitest";

import {
  COORDINATOR_TOOLS,
  MAIN_EXTRA_TOOLS,
  SANDBOX_BUILTINS,
  SUPPORT_TOOLS,
  WORKER_TOOLS,
} from "player-one/plugin-sdk/tool-policy";
import { resolveTools } from "player-one/plugin-sdk/tool-policy";
import { TOOLS_ANY_ACTIVE } from "player-one/plugin-sdk/tool-policy";
import {
  getDefaultForceLoadedSkills,
  getEffectiveSkillsConfig,
  getEffectiveToolsConfig,
  type PromptConfig,
} from "../../runtime/src/agents/prompt-config/config.js";

const EMPTY_CONFIG: PromptConfig = {
  version: 2,
  basePrompt: { mode: "custom" },
  bootstrap: { standard: {}, custom: [] },
  plugin: { jobContext: false, skillPreload: false },
  tools: { forceLoaded: [], hinted: [] },
};

/**
 * `todo` is the twin of `timer` in `universallyRequired`: both ride the
 * force-loaded tools of every non-passthrough agent, sandbox included. See
 * timer-tool-allowlists.test.ts for the same shape.
 *
 * Reachability for a jailed agent needs BOTH halves and they live in different
 * files, so a change to either alone breaks it silently:
 *
 *  - advertisement -- a jailed agent has no `tools_load` and its hint rows are
 *    suppressed, so a tool missing from `forceLoaded` can never be called;
 *  - the jail allowlist -- `SANDBOX_BUILTINS` is written to
 *    `sandbox.tools.allow`, which the fail-closed invoke gate reads.
 *
 * Advertised-but-denied is what the July 2026 advertisement bug looked like
 * from the customer's side (private-repo/1p/plans/sandbox-fixes/), and `todo` joined
 * SUPPORT_TOOLS a week after that fix landed with only the advertisement half
 * under test.
 */
describe("todo tool policy", () => {
  it("allows and advertises todo to every ordinary role, including sandbox", () => {
    for (const tools of [
      TOOLS_ANY_ACTIVE,
      MAIN_EXTRA_TOOLS,
      COORDINATOR_TOOLS,
      WORKER_TOOLS,
      SUPPORT_TOOLS,
      SANDBOX_BUILTINS,
    ]) {
      expect(tools).toContain("todo");
    }
    // 2026-11-07 (Frank): only the jailed half is still advertised every turn.
    // An ordinary agent takes the lean kernel (context_search, tools_load,
    // skills_load) with nothing universal added, so todo is allowed there and
    // loaded by name when needed (nano-tool-list names it). A jailed agent has
    // no tools_load, so for it the advertisement is unchanged.
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "main").forceLoaded).not.toContain("todo");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "support-1", true).forceLoaded).toContain("todo");
  });

  it("keeps the jail allowlist and the advertised set in step for a sandboxed agent", () => {
    // The invoke gate reads the jail allow; the model reads the advertised set.
    // A tool in one and not the other is either dead weight or an apology.
    const jailAllow = resolveTools("support").sandbox?.tools?.allow ?? [];
    expect(jailAllow).toContain("todo");
    expect(resolveTools("support").sandbox?.tools?.deny ?? []).not.toContain("todo");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "support-1", true).forceLoaded).toContain("todo");
  });

  it("survives a persisted override that predates the todo tool", () => {
    // Agents provisioned before todo existed carry a narrower stored list.
    // `universallyRequired` is unioned in so a jailed one does not have to be
    // re-forged. Since 2026-11-07 (Frank) an ordinary agent's stored list is the
    // operator's own and wins as stored: the lean kernel adds nothing universal.
    const stale: PromptConfig = {
      ...EMPTY_CONFIG,
      tools: { forceLoaded: ["read", "save_memory"], hinted: [] },
    };
    expect(getEffectiveToolsConfig(stale, "support-1", true).forceLoaded).toContain("todo");
    expect(getEffectiveToolsConfig(stale, "main", false).forceLoaded).toEqual(["read", "save_memory"]);
  });

  it("pairs the tool with the guidance that tells the agent to use it", () => {
    // nano-todo carries the whole contract for a jailed agent: `skills_load` is
    // denied in the jail and the sandbox skill tree does not ship `todos`.
    expect(getDefaultForceLoadedSkills("sandbox")).toContain("nano-todo");
    const staleSkills = {
      ...EMPTY_CONFIG,
      skills: { forceLoaded: ["sandbox-agent-core"], hinted: [] },
    } as PromptConfig;
    expect(getEffectiveSkillsConfig(staleSkills, "support-1", true).forceLoaded).toContain(
      "nano-todo",
    );
  });

  it("keeps todo out of Engram and passthrough", () => {
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "engram").forceLoaded).not.toContain("todo");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "passthrough").forceLoaded).not.toContain("todo");
  });
});
