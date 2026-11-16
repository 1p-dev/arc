import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SANDBOX_BUILTINS } from "player-one/plugin-sdk/tool-policy";
import { setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import {
  DEFAULT_CONFIGS,
  DEPRECATED_FORCE_LOADED_SKILLS,
  DEPRECATED_FORCE_LOADED_TOOLS,
  RETIRED_HINTED_SKILLS,
  ROLE_FORCE_DEFAULTS,
  arePromptCataloguesHidden,
  getDefaultConfig,
  getDefaultForceLoadedSkills,
  getDefaultForceLoadedSkillsForAgent,
  getEffectiveSkillsConfig,
  getEffectiveToolsConfig,
  resolveEffectiveHintedSkills,
  type PromptConfig,
} from "../../runtime/src/agents/prompt-config/config.js";

/**
 * CHUNK 13 PIN -- prompt-config PRECEDENCE, the rules that decide what an agent
 * actually sees.
 *
 * `getEffectiveSkillsConfig` and `getEffectiveToolsConfig` are the last word
 * before the system prompt is assembled, so their output is prompt-visible
 * content and the migration treats it as frozen bytes. Two kinds of assertion
 * appear below and they do different jobs:
 *
 *  - RELATION cases pin the resolution rules -- what beats what, what is added,
 *    what is stripped -- so a move that reorders the layering fails.
 *  - BYTE cases pin the exact resolved arrays for the four shipped roles. A
 *    relation case would pass against a module whose constants had silently
 *    changed; these will not. They are transcribed from a probe of the plugin
 *    implementation at the commit this pin lands on, and independently checked
 *    against the constant blocks in the source.
 *
 * The sandbox rows are the security half. A sandboxed agent has no `tools_load`
 * and its hints are suppressed, so its force-loaded list IS its whole reachable
 * surface: a name missing from it is unreachable, not deferred.
 */

/** A file that sets nothing, so every case below reads a default path unless it
 *  says otherwise. */
const EMPTY: PromptConfig = {
  ...getDefaultConfig("worker"),
  skills: { forceLoaded: [], hinted: [] },
  tools: { forceLoaded: [], hinted: [] },
};

function withSkills(skills: PromptConfig["skills"]): PromptConfig {
  return { ...EMPTY, skills };
}

function withTools(tools: PromptConfig["tools"]): PromptConfig {
  return { ...EMPTY, tools };
}

const NANO_BASELINE = [
  "nano-loop",
  "nano-saving-memory",
  "nano-skill-loading",
  "nano-delegate",
  // nano-jobs left 2026-11-11 (Frank): state-bound, carried by the job event
  // texts, the job tools and the job skills.
  "nano-team",
  "nano-follow-through",
  "nano-tool-naming",
  // Joined 2026-11-07 (Frank), right after nano-tool-naming: it names the basic
  // tools to load now that the default tool kernel is only three tools.
  // (`nano-platform-reference` is not here: it left this list in the base-prompt
  // split earlier the same day, and the skill is deleted.)
  "nano-tool-list",
  // `nano-narration` left on 2026-11-10 (Frank): the `[*]` progress-note rules
  // are in the channel skills, which load by the surface a turn is read on, so
  // a helper's chat that nobody reads carries none of them.
  "nano-guard",
  "nano-boundaries",
  "nano-anti-ai-voice",
  "nano-silent-reply",
  "nano-common-router",
  "nano-misc",
  "nano-todo",
  // Joined 2026-11-10 (Frank), last so no earlier position in the cached prefix
  // moves: what pins are and which tool manages them, then context notices,
  // which come from the system and are to be followed.
  "nano-pins",
  "nano-context-notices",
];

/**
 * The whole default tool surface of every active, non-jailed agent (main,
 * coordinator, worker, general, flowdown-compiler and any forged role), since
 * 2026-11-07 (Frank): find, load a tool, load a skill. It replaces the old
 * discovery kernel (teammate, context_search, skills_load, tools_search,
 * tools_load, oc_vault, save_memory, todo) plus each role's own extras
 * (read/edit/exec, the coordinator's run-control tools, flow_build). Nothing
 * universal is added on top any more (todo, timer, ui_show, ui_update, oc_vault).
 */
const LEAN_KERNEL = ["context_search", "tools_load", "skills_load"];

/** The old main/worker default, as provisioning persisted it into prompt-config.json. */
const OLD_MAIN_DEFAULT = [
  "teammate",
  "context_search",
  "skills_load",
  "tools_search",
  "tools_load",
  "oc_vault",
  "save_memory",
  "todo",
  "read",
  "edit",
  "exec",
];

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  savedEnv.set("PLAYER_ONE_HIDE_PROMPT_CATALOGUES", process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES);
  delete process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES;
  // The dynamic-tool catalogue is process-global; empty it so a case that seeds
  // one cannot leak into the next.
  setCatalogue([]);
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  setCatalogue([]);
});

// ---------------------------------------------------------------------------
// A. Skills precedence
// ---------------------------------------------------------------------------

describe("getEffectiveSkillsConfig", () => {
  it("gives passthrough nothing at all, whatever the file says", () => {
    expect(
      getEffectiveSkillsConfig(withSkills({ forceLoaded: ["x"], hinted: ["y"] }), "passthrough"),
    ).toEqual({ forceLoaded: [], hinted: [] });
  });

  it("a sandboxed agent gets the sandbox kernel, never the nano baseline", () => {
    const resolved = getEffectiveSkillsConfig(EMPTY, "anyone", true);
    expect(resolved.forceLoaded).toEqual(getDefaultForceLoadedSkillsForAgent("anyone", true));
    const sandboxCarries = new Set(["nano-guard", "nano-todo", "nano-silent-reply"]);
    for (const name of NANO_BASELINE) {
      if (sandboxCarries.has(name)) continue;
      expect(resolved.forceLoaded).not.toContain(name);
    }
    expect(resolved.forceLoaded).not.toContain("nano-agent-security");
  });

  it("a sandboxed override keeps the required set and nothing else is added", () => {
    const resolved = getEffectiveSkillsConfig(
      withSkills({ forceLoaded: ["custom-jail-skill"], hinted: [] }),
      "jailed",
      true,
    );
    expect(resolved.forceLoaded).toEqual(["custom-jail-skill", "nano-guard", "nano-todo"]);
    expect(resolved.forceLoaded).not.toContain("nano-loop");
  });

  it("a sandboxed agent gets no hints by default", () => {
    expect(getEffectiveSkillsConfig(EMPTY, "jailed", true).hinted).toEqual([]);
  });

  it("falls back to the role default force list when the file is empty", () => {
    expect(getEffectiveSkillsConfig(EMPTY, "main").forceLoaded).toEqual(
      getDefaultForceLoadedSkills("main"),
    );
    expect(getEffectiveSkillsConfig(EMPTY, "coordinator").forceLoaded).toEqual(
      getDefaultForceLoadedSkills("coordinator"),
    );
  });

  it("merges the nano baseline into a configured force list rather than replacing it", () => {
    // Skills differ from tools here: a configured SKILL list is merged with the
    // baseline, a configured TOOL list replaces the role kernel. Getting that
    // backwards is how an operator's edit silently strips a role's kit.
    const resolved = getEffectiveSkillsConfig(
      withSkills({ forceLoaded: ["my-pack-skill"], hinted: [] }),
      "ada",
    );
    expect(resolved.forceLoaded).toEqual([
      ...NANO_BASELINE,
      "nano-agent-security",
      "my-pack-skill",
    ]);
  });

  it("strips a deprecated force-loaded name from every source", () => {
    const deprecated = DEPRECATED_FORCE_LOADED_SKILLS[0]!;
    // From a persisted override...
    expect(
      getEffectiveSkillsConfig(withSkills({ forceLoaded: [deprecated], hinted: [] }), "ada")
        .forceLoaded,
    ).not.toContain(deprecated);
    // ...and from the sandbox path, which takes a different branch.
    expect(
      getEffectiveSkillsConfig(withSkills({ forceLoaded: [deprecated], hinted: [] }), "ada", true)
        .forceLoaded,
    ).not.toContain(deprecated);
    // The role defaults are filtered at source too.
    for (const role of ["main", "coordinator", "general", "sandbox"]) {
      expect(getDefaultForceLoadedSkills(role)).not.toContain(deprecated);
    }
  });

  it("strips a retired hint from every source", () => {
    const retired = RETIRED_HINTED_SKILLS[0]!;
    expect(
      getEffectiveSkillsConfig(withSkills({ forceLoaded: [], hinted: [retired, "keep"] }), "ada")
        .hinted,
    ).toEqual(["keep"]);
  });

  it("an empty hint list falls back to the role default, a non-empty one wins", () => {
    const mainDefault = getEffectiveSkillsConfig(EMPTY, "main").hinted;
    expect(mainDefault.length).toBeGreaterThan(0);
    expect(
      getEffectiveSkillsConfig(withSkills({ forceLoaded: [], hinted: ["only-this"] }), "main")
        .hinted,
    ).toEqual(["only-this"]);
  });

  it("resolves the shipped lists byte for byte", () => {
    // BYTE PIN. These arrays are what reaches the system prompt.
    expect(getEffectiveSkillsConfig(EMPTY, "main")).toEqual({
      forceLoaded: [
        "nano-main-identity",
        ...NANO_BASELINE,
        "nano-main-router",
        "nano-main-responsibilities",
        "nano-config-safety",
        "nano-services",
        "nano-agent-security",
      ],
      hinted: ["things-we-can-do"],
    });

    expect(getEffectiveSkillsConfig(EMPTY, "coordinator")).toEqual({
      forceLoaded: [
        ...NANO_BASELINE,
        "nano-config-safety",
        "nano-agent-security",
        "job-coordinator",
      ],
      // No job-debugger: nothing hints or force-loads it by default (operator, 2026-11-11).
      hinted: ["plan-update", "synthesize", "things-we-can-do"],
    });

    // An id in no role map -- every Forge-created worker.
    expect(getEffectiveSkillsConfig(EMPTY, "some-forged-agent")).toEqual({
      forceLoaded: [...NANO_BASELINE, "nano-agent-security"],
      hinted: [],
    });

    expect(getEffectiveSkillsConfig(EMPTY, "some-forged-agent", true)).toEqual({
      forceLoaded: [
        "sandbox-agent-core",
        "sandbox-remember",
        "nano-silent-reply",
        "nano-guard",
        "nano-todo",
        // Added 2026-09-04, last so no earlier position moves: the sandbox is
        // the only role whose surface carries `call_say`.
        "call-reply",
      ],
      hinted: [],
    });
  });
});

// ---------------------------------------------------------------------------
// B. Tools precedence
// ---------------------------------------------------------------------------

describe("getEffectiveToolsConfig", () => {
  it("gives Engram nothing at all, whatever the file says", () => {
    expect(
      getEffectiveToolsConfig(withTools({ forceLoaded: ["read"], hinted: ["exec"] }), "engram"),
    ).toEqual({ forceLoaded: [], hinted: [] });
  });

  it("adds nothing universal to an ordinary agent's own stored list", () => {
    // Until 2026-11-07 an ordinary agent always also held todo, timer, ui_show,
    // ui_update and oc_vault. The lean kernel (Frank) takes none of them: an
    // agent loads them by name when it needs them, so an operator's stored list
    // reads back exactly as stored.
    const resolved = getEffectiveToolsConfig(
      withTools({ forceLoaded: ["read"], hinted: [] }),
      "ada",
    );
    expect(resolved.forceLoaded).toEqual(["read"]);
  });

  it("reads a stored copy of a role's old default as the new default", () => {
    // Provisioning persisted the old role defaults into prompt-config.json, so
    // without this an existing agent would keep its long list for ever. Only an
    // exact match of an old default is recognised, with or without tools_search.
    const oldMainWithoutToolsSearch = OLD_MAIN_DEFAULT.filter((name) => name !== "tools_search");
    for (const stored of [OLD_MAIN_DEFAULT, oldMainWithoutToolsSearch]) {
      for (const agentId of ["main", "worker", "general", "ada"]) {
        expect(
          getEffectiveToolsConfig(withTools({ forceLoaded: [...stored], hinted: [] }), agentId)
            .forceLoaded,
        ).toEqual(LEAN_KERNEL);
      }
    }
    // A list that adds anything to an old default is the operator's own: it
    // wins as stored (minus the deprecated tools_search) and gets nothing added.
    const operatorOwn = [...OLD_MAIN_DEFAULT, "web_search"];
    expect(
      getEffectiveToolsConfig(withTools({ forceLoaded: operatorOwn, hinted: [] }), "main")
        .forceLoaded,
    ).toEqual(operatorOwn.filter((name) => name !== "tools_search"));
  });

  it("strips tools_search from a stored list", () => {
    // It left the kernel on 2026-11-07 and is deprecated as a force-loaded name
    // (it stays loadable by name through tools_load).
    expect(DEPRECATED_FORCE_LOADED_TOOLS).toContain("tools_search");
    expect(
      getEffectiveToolsConfig(withTools({ forceLoaded: ["tools_search", "read"], hinted: [] }), "main")
        .forceLoaded,
    ).toEqual(["read"]);
  });

  it("adds nothing universal to passthrough", () => {
    expect(getEffectiveToolsConfig(EMPTY, "passthrough")).toEqual({
      forceLoaded: [],
      hinted: [],
    });
  });

  it("a sandboxed agent gets the required tools and ui_show, without the vault or ui_update", () => {
    const resolved = getEffectiveToolsConfig(
      withTools({ forceLoaded: ["read"], hinted: [] }),
      "jailed",
      true,
    );
    // ui_show even when the stored list predates it (DECISIONS 48: cards replace user_prompt),
    // and no timer (operator ruling, 2026-10-20).
    expect(resolved.forceLoaded).toEqual(["read", "todo", "ui_show"]);
    expect(resolved.forceLoaded).not.toContain("oc_vault");
    expect(resolved.forceLoaded).not.toContain("ui_update");
  });

  it("filters the vault names out of a sandbox or passthrough override", () => {
    for (const [agentId, isSandbox] of [["jailed", true], ["passthrough", false]] as const) {
      const resolved = getEffectiveToolsConfig(
        withTools({ forceLoaded: ["oc_vault", "oc_vault_manage", "read"], hinted: [] }),
        agentId,
        isSandbox,
      );
      expect(resolved.forceLoaded).not.toContain("oc_vault");
      expect(resolved.forceLoaded).not.toContain("oc_vault_manage");
    }
  });

  it("a sandboxed agent falls back to the jailed kernel, which IS the jail floor", () => {
    // The fallback list is `SANDBOX_BUILTINS` itself rather than a hand-picked
    // subset: a subset left sandbox_search / sandbox_skills_load / timer
    // reachable but unadvertised, which reads to the operator as the agent
    // refusing to use a tool it has.
    const resolved = getEffectiveToolsConfig(EMPTY, "jailed", true);
    expect(resolved.forceLoaded).toEqual([...SANDBOX_BUILTINS]);
  });

  it("advertises the agent's own sandbox_ dynamic tools and nothing else dynamic", () => {
    setCatalogue([
      { name: "sandbox_mine", availableToAgents: ["jailed"], availableToGroups: [] },
      { name: "sandbox_group", availableToAgents: [], availableToGroups: ["support"] },
      { name: "sandbox_other", availableToAgents: ["someone-else"], availableToGroups: [] },
      { name: "not_prefixed", availableToAgents: ["jailed"], availableToGroups: [] },
    ] as never);
    const resolved = getEffectiveToolsConfig(EMPTY, "jailed", true);
    expect(resolved.forceLoaded).toContain("sandbox_mine");
    expect(resolved.forceLoaded).toContain("sandbox_group");
    expect(resolved.forceLoaded).not.toContain("sandbox_other");
    expect(resolved.forceLoaded).not.toContain("not_prefixed");
  });

  it("a sandboxed agent gets no tool hints, even with a configured list", () => {
    expect(
      getEffectiveToolsConfig(withTools({ forceLoaded: [], hinted: ["read"] }), "jailed", true)
        .hinted,
    ).toEqual([]);
  });

  it("strips the deprecated force-loaded tool names", () => {
    const resolved = getEffectiveToolsConfig(
      withTools({ forceLoaded: [...DEPRECATED_FORCE_LOADED_TOOLS, "read"], hinted: [] }),
      "ada",
    );
    for (const name of DEPRECATED_FORCE_LOADED_TOOLS) {
      expect(resolved.forceLoaded).not.toContain(name);
    }
    expect(resolved.forceLoaded).toContain("read");
  });

  it("a configured force list REPLACES the role kernel", () => {
    // The opposite of the skills rule, and the reason `ensureFlowdownCompilerPromptConfig`
    // deletes any per-agent tools override it finds: setting one would strip
    // the kernel (context_search, tools_load, skills_load; before 2026-11-07
    // also read/edit/exec) and leave the worker with only the listed names.
    const resolved = getEffectiveToolsConfig(
      withTools({ forceLoaded: ["read"], hinted: [] }),
      "worker",
    );
    expect(resolved.forceLoaded).not.toContain("context_search");
    expect(resolved.forceLoaded).not.toContain("tools_load");
    expect(resolved.forceLoaded).not.toContain("skills_load");
  });

  it("an empty hint list falls back to the role default", () => {
    // Every shipped role hints nothing explicitly today, which is what makes
    // tools-visibility's default hint recipe the effective source.
    expect(getEffectiveToolsConfig(EMPTY, "main").hinted).toEqual([]);
    expect(
      getEffectiveToolsConfig(withTools({ forceLoaded: [], hinted: ["exec"] }), "main").hinted,
    ).toEqual(["exec"]);
  });

  it("resolves the shipped tool lists byte for byte", () => {
    // BYTE PIN. These arrays go onto the API tools field every turn.
    //
    // RE-PINNED 2026-11-07 (Frank): every active, non-jailed role resolves to
    // the lean kernel and nothing is added on top. Before, main and worker were
    // the discovery kernel + read/edit/exec + timer/ui_show/ui_update, and the
    // coordinator carried its run-control tools too (read/edit/exec, the
    // coordinator's task_* / job_* / worker_* tools and flow_build now load by
    // name). The lean kernel orders tools_load before skills_load.
    for (const agentId of ["main", "worker", "some-forged-agent", "general", "flowdown-compiler", "coordinator"]) {
      expect(getEffectiveToolsConfig(EMPTY, agentId), agentId).toEqual({
        forceLoaded: ["context_search", "tools_load", "skills_load"],
        hinted: [],
      });
    }
  });
});

// ---------------------------------------------------------------------------
// C. Default configs and the env switch
// ---------------------------------------------------------------------------

describe("the shipped default configs", () => {
  it("ships one per role hint, and DEFAULT_CONFIGS is that record", () => {
    const roles = ["main", "coordinator", "worker", "engram", "passthrough", "sandbox"] as const;
    for (const role of roles) {
      expect(DEFAULT_CONFIGS[role]).toEqual(getDefaultConfig(role));
    }
    expect(Object.keys(DEFAULT_CONFIGS).sort()).toEqual([...roles].sort());
  });

  it("suppresses the native prompt for the two reserved roles and nobody else", () => {
    expect(getDefaultConfig("passthrough").basePrompt.mode).toBe("none");
    expect(getDefaultConfig("engram").basePrompt.mode).toBe("none");
    for (const role of ["main", "coordinator", "worker"] as const) {
      expect(getDefaultConfig(role).basePrompt.mode).toBe("custom");
    }
    // The sandbox kernel IS the prompt, and the builder writes it as it
    // writes every active agent's: there is no third mode.
    expect(getDefaultConfig("sandbox").basePrompt.mode).toBe("custom");
    // The seeded list IS the role's default list. It used to be a hand-copy of
    // its first two entries, and `agent_create` seeds this config on disk for
    // every plain-created jailed agent -- so `call-reply`, the sandbox's only
    // instruction about the telephone, never reached one.
    expect(getDefaultConfig("sandbox").skills).toEqual({
      forceLoaded: ROLE_FORCE_DEFAULTS.sandbox,
      hinted: [],
    });
    expect(getDefaultConfig("sandbox").skills?.forceLoaded.at(-1)).toBe("call-reply");
  });

  it("turns every bootstrap toggle off for the reserved roles", () => {
    for (const role of ["passthrough", "engram"] as const) {
      const standard = getDefaultConfig(role).bootstrap.standard;
      expect(Object.values(standard).every((on) => on === false)).toBe(true);
      expect(getDefaultConfig(role).plugin).toEqual({ jobContext: false, skillPreload: false });
    }
  });

  it("turns the default-off files off for an active role and leaves the rest on", () => {
    const standard = getDefaultConfig("worker").bootstrap.standard;
    for (const off of ["SENTRY.md", "SOUL.md", "IDENTITY.md", "TOOLS.md"]) {
      expect(standard[off]).toBe(false);
    }
    for (const on of ["AGENTS.md", "ROLE.md", "MEMORY.md", "memory.md"]) {
      expect(standard[on]).toBe(true);
    }
    // USER.md is not a bootstrap file at all: the operator's card replaces it.
    expect(standard).not.toHaveProperty("USER.md");
  });

  it("keeps skill preloading on for the sandbox role", () => {
    // The jail kernel is delivered through the ordinary tiered force-load path,
    // so turning preload off here would silently empty a sandboxed prompt.
    expect(getDefaultConfig("sandbox").plugin.skillPreload).toBe(true);
  });
});

describe("arePromptCataloguesHidden", () => {
  it("is off unless the env flag is one of the accepted truthy spellings", () => {
    expect(arePromptCataloguesHidden()).toBe(false);
    for (const value of ["1", "true", "TRUE", "yes", "on", " on "]) {
      process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES = value;
      expect(arePromptCataloguesHidden()).toBe(true);
    }
    for (const value of ["0", "false", "no", "", "maybe"]) {
      process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES = value;
      expect(arePromptCataloguesHidden()).toBe(false);
    }
  });
});

describe("resolveEffectiveHintedSkills", () => {
  it("falls back to the role defaults when no workspace is given", async () => {
    expect([...(await resolveEffectiveHintedSkills("main"))]).toEqual(
      getEffectiveSkillsConfig(EMPTY, "main").hinted,
    );
  });

  it("falls back to the role defaults when the workspace has no config", async () => {
    // The search boost must not go empty just because an agent never opened
    // PromptTab.
    const resolved = await resolveEffectiveHintedSkills("main", "/nonexistent/workspace/lane13");
    expect(resolved.size).toBeGreaterThan(0);
  });
});
