/**
 * Pins for chunk 10-skills of the plugin migration.
 *
 * Drives `resolveSkillVisibilityFromInputs` in
 * `runtime/src/agents/skills/visibility.ts`, where the decision now lives, and
 * the plugin's thin caller that feeds it. Every assertion is behaviour the
 * plugin resolver had before the move; nothing here asserts what the code
 * SHOULD do.
 *
 * The policy is an INPUT to the runtime module, so most cases hand it in
 * directly and the suite says exactly what it is testing. The last block drives
 * the plugin caller instead, to prove it gathers the right inputs -- the half a
 * pure-function test cannot see.
 *
 * What is deliberately real, not stubbed:
 *  - `runtime/src/agents/prompt-config/config.ts`. The role force/hint
 *    defaults, the nano
 *    baseline, the sandbox kernel set and the retired-name strips are the
 *    policy the caller resolves, and they are pure functions of the agent id.
 *    The cases below build their `effective` input by calling it for real, so
 *    the pin is of the policy and not of a hand-written stand-in.
 *  - the canon path resolver. Every skills path here comes from `PLAYER_ONE_HOME`
 *    through the canon's `playerOneConfigHomePath`; no literal and no
 *    `os.homedir()` mock (AGENTS.md rule 4, and the reason T1's handed-in
 *    `legacy-memory-style-skills` case was red).
 *
 * What is stubbed, and why: the modules the runtime resolver reaches that
 * touch disk or process state -- the precedence chain (`./resolution.js`), the
 * active project the project skill scope reads (`./resolution-context.js`), the
 * session loaded-skills accessor (`sessions/session-skill-state.js`) and the
 * project skills config (`projects/skills-store.js`). They are mocked at those
 * modules, not at the seams that re-export them: a mock aimed at a seam the
 * code no longer goes through is an inert double that lets the suite pass or
 * fail for the wrong reason.
 *
 * Coverage matrix rows A1-A22, G5, H1:
 * .local/plugin-migration/10-skills/TESTS.md
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IndexEntry = {
  name: string;
  description: string;
  emoji?: string;
  tags: string[];
  tier: "core" | "deferred";
  path: string;
  isWorkspaceLocal?: boolean;
  isProjectLocal?: boolean;
  role?: string;
};

const stubs = vi.hoisted(() => ({
  searchIndex: [] as unknown[],
  workspaceSkills: new Map<string, unknown[]>(),
  projectSkills: [] as unknown[],
  projectConfig: { version: 1 as const, forceLoaded: [] as string[], hinted: [] as string[] },
  activeProjectId: undefined as string | undefined,
  sandboxed: new Set<string>(),
  sessionLoaded: [] as string[],
  voiceActive: false,
  speakBack: false,
  /** Names the precedence chain must report as a MISS. Everything else hits. */
  unresolvable: new Set<string>(),
  /** Per-name `source` the precedence chain reports. Default "global". */
  sources: new Map<string, string>(),
  catalogMeta: new Map<string, { description: string; emoji?: string; path: string }>(),
  resolveCalls: [] as Array<{ name: string; context: Record<string, unknown> }>,
  workspaceDiscoveryCalls: [] as string[],
  skillFileFor: ((_name: string) => "") as (name: string) => string,
}));

// The active project lives below the chain now (resolution-context.ts), where
// the project skill scope reads it; a double on resolution.js would be inert.
vi.mock("../../runtime/src/agents/skills/resolution-context.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveActiveProjectId: () => stubs.activeProjectId,
}));

vi.mock("../../runtime/src/agents/skills/resolution.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveSkillWithContext: async (name: string, context: Record<string, unknown>) => {
    stubs.resolveCalls.push({ name, context });
    if (stubs.unresolvable.has(name)) return null;
    return {
      dir: "",
      skillFile: stubs.skillFileFor(name),
      content: `body of ${name}`,
      source: stubs.sources.get(name) ?? "global",
    };
  },
  catalogSkillMeta: async (name: string) => stubs.catalogMeta.get(name) ?? null,
}));

vi.mock("../../runtime/src/sessions/session-skill-state.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLoadedSkills: () => stubs.sessionLoaded,
}));

vi.mock("../../runtime/src/projects/skills-store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readProjectSkillsConfig: async () => stubs.projectConfig,
}));

// Doubles follow the code: the wrapper moved into the runtime and imports
// these modules directly, so a double on the seam it no longer uses is inert.
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string) => stubs.sandboxed.has(agentId),
}));

// The wrapper reached these through the plugin's skills-sync, which only
// RE-EXPORTED them; it now imports the runtime module they live in.
vi.mock("../../runtime/src/agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSearchIndex: () => stubs.searchIndex,
  discoverWorkspaceSkills: async (dir: string) => {
    stubs.workspaceDiscoveryCalls.push(dir);
    return stubs.workspaceSkills.get(dir) ?? [];
  },
  discoverProjectSkills: async () => stubs.projectSkills,
}));

// `player-one-voice` was one specifier over TWO runtime modules, so the single
// double becomes two -- one per module the wrapper now imports from.
vi.mock("../../runtime/src/voice/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasActiveVoiceCall: () => stubs.voiceActive,
}));

vi.mock("../../runtime/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  shouldUseSpeakBackMode: () => stubs.speakBack,
}));

import { playerOneConfigHomePath } from "../../runtime/src/canon/paths.js";
import {
  resetWorkspaceSkillsCacheForTest,
  resolveSkillVisibilityFromInputs,
  type SkillVisibilityInputs,
} from "../../runtime/src/agents/skills/visibility.js";
import { SPEAK_BACK_SKILL } from "../../runtime/src/voice/conversation-modes.js";
import { VOICE_SKILL } from "../../runtime/src/voice/sessions.js";
import {
  DEPRECATED_FORCE_LOADED_SKILLS,
  RETIRED_HINTED_SKILLS,
  ROLE_FORCE_DEFAULTS,
  getEffectiveSkillsConfig,
  type PromptConfig,
} from "../../runtime/src/agents/prompt-config/config.js";
import { resolveSkillVisibility } from "../../runtime/src/agents/skills/visibility-resolve.js";

/** An agent id whose role defaults are empty on BOTH tiers, so a merge test
 *  shows the merge and nothing else. `engram` is that id today. */
const BARE_AGENT = "engram";

/**
 * Drive the runtime resolver with the same arguments the plugin caller takes,
 * so each case reads as the behaviour it pins rather than as input plumbing.
 * The policy comes from the REAL prompt-config, and the live-mode names are
 * assembled exactly as the caller assembles them.
 */
async function visibility(
  cfg: PromptConfig,
  agentId: string,
  sessionKey: string,
  workspaceDir?: string,
) {
  const isSandbox = stubs.sandboxed.has(agentId);
  const inputs: SkillVisibilityInputs = {
    effective: getEffectiveSkillsConfig(cfg, agentId, isSandbox),
    isSandbox,
    modeForced: [
      ...(stubs.voiceActive ? [VOICE_SKILL] : []),
      ...(stubs.speakBack ? [SPEAK_BACK_SKILL] : []),
    ],
    searchIndex: stubs.searchIndex as SkillVisibilityInputs["searchIndex"],
    discoverWorkspaceSkills: async (dir: string) => {
      stubs.workspaceDiscoveryCalls.push(dir);
      return (stubs.workspaceSkills.get(dir) ?? []) as SkillVisibilityInputs["searchIndex"];
    },
    discoverProjectSkills: async () => stubs.projectSkills as SkillVisibilityInputs["searchIndex"],
  };
  return await resolveSkillVisibilityFromInputs(inputs, agentId, sessionKey, workspaceDir);
}

let home: string;
let previousHome: string | undefined;
let workspace: string;
let seq = 0;

function config(skills: { forceLoaded: string[]; hinted: string[] } = { forceLoaded: [], hinted: [] }): PromptConfig {
  return {
    version: 2,
    basePrompt: { mode: "custom" },
    bootstrap: { standard: {}, custom: [] },
    plugin: { jobContext: false, skillPreload: true },
    skills,
    tools: { forceLoaded: [], hinted: [] },
  } as PromptConfig;
}

function indexEntry(name: string, overrides: Partial<IndexEntry> = {}): IndexEntry {
  return {
    name,
    description: `${name} description`,
    tags: [],
    tier: "deferred",
    path: playerOneConfigHomePath("skills", name, "SKILL.md"),
    ...overrides,
  };
}

/** A fresh workspace root per case: the resolver's discovery cache is module
 *  scoped and keyed on the workspace path, so reusing one leaks between tests. */
function freshWorkspace(withSkillsDir: boolean): string {
  const dir = join(home, `workspace-${++seq}`);
  mkdirSync(dir, { recursive: true });
  if (withSkillsDir) mkdirSync(join(dir, "skills"), { recursive: true });
  return dir;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-visibility-tiers-"));
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = home;
  mkdirSync(join(home, ".1p"), { recursive: true });
  workspace = freshWorkspace(true);

  stubs.searchIndex = [];
  stubs.workspaceSkills = new Map();
  stubs.projectSkills = [];
  stubs.projectConfig = { version: 1, forceLoaded: [], hinted: [] };
  stubs.activeProjectId = undefined;
  stubs.sandboxed = new Set();
  stubs.sessionLoaded = [];
  stubs.voiceActive = false;
  stubs.speakBack = false;
  stubs.unresolvable = new Set();
  stubs.sources = new Map();
  stubs.catalogMeta = new Map();
  stubs.resolveCalls = [];
  stubs.workspaceDiscoveryCalls = [];
  resetWorkspaceSkillsCacheForTest();
  stubs.skillFileFor = (name: string) => playerOneConfigHomePath("skills", name, "SKILL.md");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.PLAYER_ONE_HOME;
  else process.env.PLAYER_ONE_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("skills-visibility: the force-loaded set", () => {
  it("passes main's role defaults through with dedup and the deprecated strip", async () => {
    const result = await visibility(config(), "main", "sess", workspace);

    const expected = [
      ...new Set(ROLE_FORCE_DEFAULTS.main!.filter((n) => !DEPRECATED_FORCE_LOADED_SKILLS.includes(n))),
    ];
    expect(result.forceLoaded.map((s) => s.name)).toEqual(expected);
    // Main's whole default set is nano-*, so the nano partition is a no-op and
    // the configured order survives intact: identity first, security last.
    expect(result.forceLoaded[0]!.name).toBe("nano-main-identity");
    expect(result.forceLoaded.at(-1)!.name).toBe("nano-agent-security");
    // Bodies come from the precedence chain, one call per name, in list order.
    expect(stubs.resolveCalls.map((c) => c.name)).toEqual(expected);
    expect(result.forceLoaded[0]!.content).toBe("body of nano-main-identity");
  });

  it("merges the four runtime force-load sources in a fixed order", async () => {
    stubs.activeProjectId = "proj-1";
    stubs.projectConfig = { version: 1, forceLoaded: ["from-project"], hinted: [] };
    stubs.sessionLoaded = ["from-session"];
    stubs.voiceActive = true;
    stubs.speakBack = true;

    const result = await visibility(config(), BARE_AGENT, "sess", workspace);

    expect(result.forceLoaded.map((s) => s.name)).toEqual([
      "from-project",
      "from-session",
      VOICE_SKILL,
      SPEAK_BACK_SKILL,
    ]);
  });

  it("still carries the nano baseline and security when an agent configures its own list", async () => {
    const result = await visibility(
      config({ forceLoaded: ["custom-one"], hinted: [] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    const names = result.forceLoaded.map((s) => s.name);
    expect(names[0]).toBe("nano-loop");
    expect(names).toContain("nano-agent-security");
    expect(names.at(-1)).toBe("custom-one");
  });

  it("orders nano skills ahead of the rest and preserves order inside each block", async () => {
    const result = await visibility(
      config({ forceLoaded: ["job-coordinator", "nano-todo", "toolbox"], hinted: [] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    const names = result.forceLoaded.map((s) => s.name);
    const nanos = names.filter((n) => n.startsWith("nano-"));
    const rest = names.filter((n) => !n.startsWith("nano-"));
    expect(names).toEqual([...nanos, ...rest]);
    expect(rest).toEqual(["job-coordinator", "toolbox"]);
    // nano-todo is already in the baseline, so the configured repeat does not
    // move it to the end of the nano block.
    expect(nanos.indexOf("nano-loop")).toBeLessThan(nanos.indexOf("nano-todo"));
  });

  it("dedupes a repeated name at its first position", async () => {
    stubs.activeProjectId = "proj-1";
    stubs.projectConfig = { version: 1, forceLoaded: ["shared-name"], hinted: [] };
    stubs.sessionLoaded = ["shared-name", "session-only"];

    const result = await visibility(config(), BARE_AGENT, "sess", workspace);

    expect(result.forceLoaded.map((s) => s.name)).toEqual(["shared-name", "session-only"]);
  });

  it("force-loads channel-voice for the lifetime of a live call, and only then", async () => {
    stubs.voiceActive = true;
    const withCall = await visibility(config(), BARE_AGENT, "sess", workspace);
    expect(withCall.forceLoaded.map((s) => s.name)).toEqual([VOICE_SKILL]);

    stubs.voiceActive = false;
    const withoutCall = await visibility(config(), BARE_AGENT, "sess", workspace);
    expect(withoutCall.forceLoaded).toEqual([]);
  });

  it("force-loads audio-respond in speak-back mode", async () => {
    stubs.speakBack = true;
    const result = await visibility(config(), BARE_AGENT, "sess", workspace);
    expect(result.forceLoaded.map((s) => s.name)).toEqual([SPEAK_BACK_SKILL]);
  });

  it("drops a force-loaded skill the precedence chain cannot resolve", async () => {
    stubs.unresolvable.add("absent");
    stubs.sessionLoaded = ["present", "absent"];

    const result = await visibility(config(), BARE_AGENT, "sess", workspace);

    expect(result.forceLoaded.map((s) => s.name)).toEqual(["present"]);
    // The miss is still attempted -- it is dropped, not skipped.
    expect(stubs.resolveCalls.map((c) => c.name)).toEqual(["present", "absent"]);
  });

  it("gives the passthrough agent no force-loaded and no hinted skills", async () => {
    stubs.searchIndex = [indexEntry("alpha")];

    const result = await visibility(config(), "passthrough", "sess", workspace);

    expect(result.forceLoaded).toEqual([]);
    expect(result.hinted).toEqual([]);
    // Discovery is not suppressed: the catalogue is still listed.
    expect(result.discoverable.map((s) => s.name)).toEqual(["alpha"]);
  });
});

describe("skills-visibility: sandbox jailing", () => {
  it("force-loads only the sandbox kernel set, never the nano baseline", async () => {
    stubs.sandboxed.add("sandy");

    const result = await visibility(config(), "sandy", "sess", workspace);

    expect(new Set(result.forceLoaded.map((s) => s.name))).toEqual(
      new Set(ROLE_FORCE_DEFAULTS.sandbox!),
    );
    expect(result.forceLoaded.map((s) => s.name)).not.toContain("nano-agent-security");
    expect(result.forceLoaded.map((s) => s.name)).not.toContain("nano-loop");
    expect(result.hinted).toEqual([]);
  });

  it("keeps a configured sandbox list but re-adds the required nano set", async () => {
    stubs.sandboxed.add("sandy");

    const result = await visibility(
      config({ forceLoaded: ["sandbox-agent-core"], hinted: [] }),
      "sandy",
      "sess",
      workspace,
    );

    const names = result.forceLoaded.map((s) => s.name);
    expect(names).toContain("sandbox-agent-core");
    expect(names).toContain("nano-guard");
    expect(names).toContain("nano-todo");
    expect(names).not.toContain("nano-agent-security");
  });

  /**
   * The sandbox boundary, ruled by the operator 2026-08-29 after this suite
   * pinned the gap. A jailed agent's hint tier is jailed like its discoverable
   * tier: an explicit `skills.hinted` in a sandboxed agent's prompt-config
   * cannot name a skill outside the jail. The pair is the point -- one case
   * proves the boundary holds, the next proves it did not close on everyone.
   */
  it("drops a hinted skill that lies outside a jailed agent's workspace", async () => {
    stubs.sandboxed.add("sandy");
    stubs.searchIndex = [indexEntry("platform-internals")];
    const jailed = freshWorkspace(true);
    stubs.workspaceSkills.set(jailed, [indexEntry("own-pack", { isWorkspaceLocal: true })]);

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["platform-internals", "own-pack"] }),
      "sandy",
      "sess",
      jailed,
    );

    // Its own workspace skill still hints; the platform skill does not.
    expect(result.hinted.map((s) => s.name)).toEqual(["own-pack"]);
  });

  it("drops every hint when a jailed agent has no workspace to see", async () => {
    stubs.sandboxed.add("sandy");
    stubs.searchIndex = [indexEntry("platform-internals")];

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["platform-internals"] }),
      "sandy",
      "sess",
      undefined,
    );

    expect(result.hinted).toEqual([]);
  });

  it("leaves an UNJAILED agent's explicit hint list exactly as it was", async () => {
    // The control on the fix: the same list, the same index, no sandbox flag.
    // A jail that closed on everyone would fail here and nowhere else.
    stubs.searchIndex = [indexEntry("platform-internals")];
    const ws = freshWorkspace(true);
    stubs.workspaceSkills.set(ws, [indexEntry("own-pack", { isWorkspaceLocal: true })]);

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["platform-internals", "own-pack"] }),
      BARE_AGENT,
      "sess",
      ws,
    );

    expect(result.hinted.map((s) => s.name)).toEqual(["platform-internals", "own-pack"]);
  });

  it("still hints an unjailed agent a name the index does not carry", async () => {
    // The jail filters on index membership, so it must not touch the catalog
    // fallback that a hinted skill-data child depends on.
    stubs.catalogMeta.set("skill-learning", {
      description: "how to turn a lesson into a skill",
      path: playerOneConfigHomePath("skill-data", "skill-learning", "SKILL.md"),
    });

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["skill-learning"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.hinted.map((s) => s.name)).toEqual(["skill-learning"]);
  });

  it("never lets the global catalogue reach a jailed agent", async () => {
    stubs.sandboxed.add("sandy");
    stubs.searchIndex = [indexEntry("platform-internals")];
    const jailed = freshWorkspace(true);
    stubs.workspaceSkills.set(jailed, [indexEntry("own-pack", { isWorkspaceLocal: true })]);

    const result = await visibility(config(), "sandy", "sess", jailed);

    expect(result.discoverable.map((s) => s.name)).toEqual(["own-pack"]);
  });

  it("shows a jailed agent with no workspace nothing at all", async () => {
    stubs.sandboxed.add("sandy");
    stubs.searchIndex = [indexEntry("platform-internals")];

    const result = await visibility(config(), "sandy", "sess", undefined);

    expect(result.discoverable).toEqual([]);
  });

  it("resolves a jailed agent's bodies without a session key", async () => {
    stubs.sandboxed.add("sandy");

    await visibility(config(), "sandy", "sess", workspace);

    expect(stubs.resolveCalls.length).toBeGreaterThan(0);
    for (const call of stubs.resolveCalls) {
      expect(call.context).not.toHaveProperty("sessionKey");
      expect(call.context.agentId).toBe("sandy");
      expect(call.context.workspaceDir).toBe(workspace);
    }
  });
});

describe("skills-visibility: the merged index", () => {
  it("lets workspace skills win a name collision and lead the index", async () => {
    stubs.searchIndex = [
      indexEntry("shared", { description: "global copy" }),
      indexEntry("only-global"),
    ];
    const ws = freshWorkspace(true);
    stubs.workspaceSkills.set(ws, [
      indexEntry("shared", { description: "workspace copy", isWorkspaceLocal: true }),
    ]);

    const result = await visibility(config(), BARE_AGENT, "sess", ws);

    expect(result.discoverable).toEqual([
      { name: "shared", description: "workspace copy" },
      { name: "only-global", description: "only-global description" },
    ]);
  });

  it("lets project skills lead over both workspace and global", async () => {
    stubs.activeProjectId = "proj-1";
    stubs.searchIndex = [indexEntry("shared", { description: "global copy" })];
    const ws = freshWorkspace(true);
    stubs.workspaceSkills.set(ws, [
      indexEntry("shared", { description: "workspace copy", isWorkspaceLocal: true }),
    ]);
    stubs.projectSkills = [
      indexEntry("shared", { description: "project copy", isProjectLocal: true }),
    ];

    const result = await visibility(config(), BARE_AGENT, "sess", ws);

    expect(result.discoverable).toEqual([{ name: "shared", description: "project copy" }]);
  });

  it("makes discoverable the remainder of the merged index", async () => {
    stubs.searchIndex = [indexEntry("forced"), indexEntry("hint-me"), indexEntry("left-over")];
    stubs.sessionLoaded = ["forced"];

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["hint-me"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.discoverable.map((s) => s.name)).toEqual(["left-over"]);
  });

  it("caches workspace discovery against the skills dir stat", async () => {
    const ws = freshWorkspace(true);
    stubs.workspaceSkills.set(ws, [indexEntry("cached", { isWorkspaceLocal: true })]);

    await visibility(config(), BARE_AGENT, "sess", ws);
    await visibility(config(), BARE_AGENT, "sess", ws);
    expect(stubs.workspaceDiscoveryCalls.filter((d) => d === ws)).toHaveLength(1);

    // A workspace with no skills/ dir costs one ENOENT stat and never discovers:
    // the cheap path every non-forged agent takes on every turn.
    const bare = freshWorkspace(false);
    const result = await visibility(config(), BARE_AGENT, "sess", bare);
    expect(stubs.workspaceDiscoveryCalls).not.toContain(bare);
    expect(result.discoverable).toEqual([]);
  });
});

describe("skills-visibility: hints", () => {
  it("never repeats a force-loaded name as a hint", async () => {
    stubs.searchIndex = [indexEntry("both")];
    stubs.sessionLoaded = ["both"];

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["both"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.forceLoaded.map((s) => s.name)).toEqual(["both"]);
    expect(result.hinted).toEqual([]);
  });

  it("renders a search-hidden child's description from the catalog", async () => {
    const childPath = playerOneConfigHomePath("skill-data", "skill-learning", "SKILL.md");
    stubs.catalogMeta.set("skill-learning", {
      description: "how to turn a lesson into a skill",
      emoji: "📚",
      path: childPath,
    });

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["skill-learning"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.hinted).toEqual([
      {
        name: "skill-learning",
        description: "how to turn a lesson into a skill",
        emoji: "📚",
        path: childPath,
        promptScope: "shared",
      },
    ]);
  });

  it("warns and renders blank only for a genuinely absent hinted skill", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["ghost"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.hinted).toEqual([
      {
        name: "ghost",
        description: "",
        path: playerOneConfigHomePath("skills", "ghost", "SKILL.md"),
        promptScope: "shared",
      },
    ]);
    expect(log.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
      '[skills-visibility] WARN: skill "ghost" not in search index',
    );
  });

  it("warns when an indexed skill carries no description", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    stubs.searchIndex = [indexEntry("blank", { description: "" })];

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["blank"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.hinted.map((s) => s.name)).toEqual(["blank"]);
    expect(log.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
      '[skills-visibility] WARN: skill "blank" in index but no description',
    );
  });

  it("strips retired hint names for every role", async () => {
    stubs.searchIndex = RETIRED_HINTED_SKILLS.map((name) => indexEntry(name));

    const result = await visibility(
      config({ forceLoaded: [], hinted: [...RETIRED_HINTED_SKILLS] }),
      "main",
      "sess",
      workspace,
    );

    expect(result.hinted).toEqual([]);
  });

  it("adds the active project's hinted list to the agent's own", async () => {
    stubs.activeProjectId = "proj-1";
    stubs.projectConfig = { version: 1, forceLoaded: [], hinted: ["project-hint"] };
    stubs.projectSkills = [indexEntry("project-hint", { isProjectLocal: true })];

    const result = await visibility(
      config({ forceLoaded: [], hinted: ["agent-hint"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.hinted.map((s) => s.name)).toEqual(["agent-hint", "project-hint"]);
  });
});

describe("skills-visibility: prompt cache scopes", () => {
  it("maps a resolved source to its prompt cache scope", async () => {
    const cases: Array<[string, string]> = [
      ["from-workspace", "workspace"],
      ["from-project", "project/skills"],
      ["from-role", "global/main"],
      ["from-global", "global"],
      ["from-custom", "custom"],
      ["from-child", "child"],
    ];
    for (const [name, source] of cases) stubs.sources.set(name, source);
    stubs.sessionLoaded = cases.map(([name]) => name);

    const result = await visibility(config(), BARE_AGENT, "sess", workspace);

    expect(Object.fromEntries(result.forceLoaded.map((s) => [s.name, s.promptScope]))).toEqual({
      "from-workspace": "agent",
      "from-project": "role",
      "from-role": "role",
      "from-global": "shared",
      "from-custom": "shared",
      "from-child": "shared",
    });
  });

  it("maps an index entry to its prompt cache scope", async () => {
    const ws = freshWorkspace(true);
    stubs.workspaceSkills.set(ws, [indexEntry("ws-skill", { isWorkspaceLocal: true })]);
    stubs.searchIndex = [indexEntry("role-skill", { role: "main" }), indexEntry("plain-skill")];
    stubs.activeProjectId = "proj-1";
    stubs.projectSkills = [indexEntry("project-skill", { isProjectLocal: true })];

    const result = await visibility(
      config({
        forceLoaded: [],
        hinted: ["ws-skill", "role-skill", "plain-skill", "project-skill"],
      }),
      BARE_AGENT,
      "sess",
      ws,
    );

    expect(Object.fromEntries(result.hinted.map((s) => [s.name, s.promptScope]))).toEqual({
      "ws-skill": "agent",
      "role-skill": "role",
      "plain-skill": "shared",
      "project-skill": "role",
    });
  });
});

describe("skills-visibility: notes stay off the prompt path", () => {
  it("never reads a NOTES.md while building the prompt tiers", async () => {
    const ws = freshWorkspace(true);
    mkdirSync(join(ws, "skills", "noted"), { recursive: true });
    writeFileSync(join(ws, "skills", "noted", "NOTES.md"), "SHOULD_NEVER_REACH_THE_PROMPT", "utf8");
    stubs.workspaceSkills.set(ws, [indexEntry("noted", { isWorkspaceLocal: true })]);
    stubs.sources.set("noted", "workspace");
    stubs.sessionLoaded = ["noted"];

    const result = await visibility(config(), BARE_AGENT, "sess", ws);

    expect(result.forceLoaded.map((s) => s.name)).toEqual(["noted"]);
    expect(JSON.stringify(result)).not.toContain("SHOULD_NEVER_REACH_THE_PROMPT");
  });
});

/**
 * The runtime resolver is pure with respect to where its inputs came from, so a
 * pure-function test cannot see the half that matters in production: whether
 * the plugin caller gathers the RIGHT inputs. These drive
 * `plugin/src/skills-visibility.ts` itself.
 */
describe("the plugin caller: what it hands the gateway", () => {
  it("passes the sandbox-aware policy for a jailed agent", async () => {
    stubs.sandboxed.add("sandy");

    const result = await resolveSkillVisibility(config(), "sandy", "sess", workspace);

    // Proof it asked prompt-config with isSandbox=true: the kernel set, not the
    // nano baseline, is what came back.
    expect(new Set(result.forceLoaded.map((s) => s.name))).toEqual(
      new Set(ROLE_FORCE_DEFAULTS.sandbox!),
    );
    expect(result.forceLoaded.map((s) => s.name)).not.toContain("nano-agent-security");
  });

  it("passes the ordinary policy for an unjailed agent", async () => {
    const result = await resolveSkillVisibility(config(), "main", "sess", workspace);
    expect(result.forceLoaded.map((s) => s.name)).toEqual([
      ...new Set(ROLE_FORCE_DEFAULTS.main!.filter((n) => !DEPRECATED_FORCE_LOADED_SKILLS.includes(n))),
    ]);
  });

  it("puts the voice skill before the speak-back skill in modeForced", async () => {
    stubs.voiceActive = true;
    stubs.speakBack = true;

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);

    expect(result.forceLoaded.map((s) => s.name)).toEqual([VOICE_SKILL, SPEAK_BACK_SKILL]);
  });

  it("hands over the search index and the workspace discovery function", async () => {
    stubs.searchIndex = [indexEntry("from-the-index")];
    const ws = freshWorkspace(true);
    stubs.workspaceSkills.set(ws, [indexEntry("from-the-workspace", { isWorkspaceLocal: true })]);

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", ws);

    expect(result.discoverable.map((s) => s.name)).toEqual([
      "from-the-workspace",
      "from-the-index",
    ]);
    // Control: the workspace function was actually called, so an empty result
    // could not have come from never asking.
    expect(stubs.workspaceDiscoveryCalls).toContain(ws);
  });

  it("adds no mode skills when neither mode is live", async () => {
    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);
    expect(result.forceLoaded).toEqual([]);
  });
});
