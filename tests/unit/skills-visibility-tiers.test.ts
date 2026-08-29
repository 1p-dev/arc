/**
 * Pins for chunk 10-skills of the plugin migration.
 *
 * Characterises `resolveSkillVisibility` and `readSkillContent` as they behave
 * TODAY in `plugin/src/skills-visibility.ts`, so the move into
 * `easyclaw/src/agents/skills/` can be proved behaviour-preserving. Nothing
 * here asserts what the code SHOULD do; every assertion is the present truth.
 * The module had no unit coverage before this: the only suite that called it
 * (`project-skills-runtime.test.ts`) made one call, and the visibility smoke
 * suite is a live e2e that needs WS and SSH to a real gateway.
 *
 * What is deliberately real, not stubbed:
 *  - `plugin/src/prompt-config.ts`. The role force/hint defaults, the nano
 *    baseline, the sandbox kernel set and the retired-name strips are the
 *    policy this resolver applies, and they are pure functions of the agent id.
 *    Stubbing them would pin the plumbing and lose the policy.
 *  - the canon path resolver. Every skills path here comes from `EASY_HOME`
 *    through `configHomePath` / `getCustomSkillsDir`; no literal and no
 *    `os.homedir()` mock (AGENTS.md rule 4, and the reason T1's handed-in
 *    `legacy-memory-style-skills` case was red).
 *
 * What is stubbed, and why: the collaborators that reach disk or process state
 * on the turn path -- the search index and workspace/project discovery
 * (`skills-sync.ts`), the precedence chain (the `easy/plugin-sdk/easy-skills` seam), the session
 * loaded-skills accessor (the `easy-session-index` seam), and the two live-mode
 * registries (voice, speak-back). Each belongs to another module or another
 * chunk; this suite pins the MERGE, the ORDER and the SCOPE decisions that
 * belong to skills-visibility itself.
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

vi.mock("../../plugin/src/skills-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSearchIndex: () => stubs.searchIndex,
  discoverWorkspaceSkills: async (dir: string) => {
    stubs.workspaceDiscoveryCalls.push(dir);
    return stubs.workspaceSkills.get(dir) ?? [];
  },
  discoverProjectSkills: async () => stubs.projectSkills,
}));

vi.mock("easy/plugin-sdk/easy-skills", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveActiveProjectId: () => stubs.activeProjectId,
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

vi.mock("easy/plugin-sdk/easy-agents", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentSandboxed: (agentId: string) => stubs.sandboxed.has(agentId),
}));

vi.mock("easy/plugin-sdk/easy-session-index", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLoadedSkills: () => stubs.sessionLoaded,
}));

vi.mock("easy/plugin-sdk/projects", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readProjectSkillsConfig: async () => stubs.projectConfig,
}));

vi.mock("../../plugin/src/voice-sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasActiveVoiceCall: () => stubs.voiceActive,
}));

vi.mock("../../plugin/src/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  shouldUseSpeakBackMode: () => stubs.speakBack,
}));

import { configHomePath, getCustomSkillsDir } from "easy/plugin-sdk/easy-paths";
import { SPEAK_BACK_SKILL } from "../../plugin/src/conversation-modes.js";
import {
  DEPRECATED_FORCE_LOADED_SKILLS,
  RETIRED_HINTED_SKILLS,
  ROLE_FORCE_DEFAULTS,
  type PromptConfig,
} from "../../plugin/src/prompt-config.js";
import { readSkillContent, resolveSkillVisibility } from "../../plugin/src/skills-visibility.js";
import { VOICE_SKILL } from "../../plugin/src/voice-sessions.js";

/** An agent id whose role defaults are empty on BOTH tiers, so a merge test
 *  shows the merge and nothing else. `engram` is that id today. */
const BARE_AGENT = "engram";

let home: string;
let previousHome: string | undefined;
let workspace: string;
let seq = 0;

function config(skills: { forceLoaded: string[]; hinted: string[] } = { forceLoaded: [], hinted: [] }): PromptConfig {
  return {
    version: 2,
    basePrompt: { mode: "full" },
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
    path: configHomePath("skills", name, "SKILL.md"),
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
  previousHome = process.env.EASY_HOME;
  process.env.EASY_HOME = home;
  mkdirSync(join(home, ".openclaw"), { recursive: true });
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
  stubs.skillFileFor = (name: string) => configHomePath("skills", name, "SKILL.md");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.EASY_HOME;
  else process.env.EASY_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("skills-visibility: the force-loaded set", () => {
  it("passes main's role defaults through with dedup and the deprecated strip", async () => {
    const result = await resolveSkillVisibility(config(), "main", "sess", workspace);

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

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);

    expect(result.forceLoaded.map((s) => s.name)).toEqual([
      "from-project",
      "from-session",
      VOICE_SKILL,
      SPEAK_BACK_SKILL,
    ]);
  });

  it("still carries the nano baseline and security when an agent configures its own list", async () => {
    const result = await resolveSkillVisibility(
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
    const result = await resolveSkillVisibility(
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

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);

    expect(result.forceLoaded.map((s) => s.name)).toEqual(["shared-name", "session-only"]);
  });

  it("force-loads channel-voice for the lifetime of a live call, and only then", async () => {
    stubs.voiceActive = true;
    const withCall = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);
    expect(withCall.forceLoaded.map((s) => s.name)).toEqual([VOICE_SKILL]);

    stubs.voiceActive = false;
    const withoutCall = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);
    expect(withoutCall.forceLoaded).toEqual([]);
  });

  it("force-loads audio-respond in speak-back mode", async () => {
    stubs.speakBack = true;
    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);
    expect(result.forceLoaded.map((s) => s.name)).toEqual([SPEAK_BACK_SKILL]);
  });

  it("drops a force-loaded skill the precedence chain cannot resolve", async () => {
    stubs.unresolvable.add("absent");
    stubs.sessionLoaded = ["present", "absent"];

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);

    expect(result.forceLoaded.map((s) => s.name)).toEqual(["present"]);
    // The miss is still attempted -- it is dropped, not skipped.
    expect(stubs.resolveCalls.map((c) => c.name)).toEqual(["present", "absent"]);
  });

  it("gives the passthrough agent no force-loaded and no hinted skills", async () => {
    stubs.searchIndex = [indexEntry("alpha")];

    const result = await resolveSkillVisibility(config(), "passthrough", "sess", workspace);

    expect(result.forceLoaded).toEqual([]);
    expect(result.hinted).toEqual([]);
    // Discovery is not suppressed: the catalogue is still listed.
    expect(result.discoverable.map((s) => s.name)).toEqual(["alpha"]);
  });
});

describe("skills-visibility: sandbox jailing", () => {
  it("force-loads only the sandbox kernel set, never the nano baseline", async () => {
    stubs.sandboxed.add("sandy");

    const result = await resolveSkillVisibility(config(), "sandy", "sess", workspace);

    expect(new Set(result.forceLoaded.map((s) => s.name))).toEqual(
      new Set(ROLE_FORCE_DEFAULTS.sandbox!),
    );
    expect(result.forceLoaded.map((s) => s.name)).not.toContain("nano-agent-security");
    expect(result.forceLoaded.map((s) => s.name)).not.toContain("nano-loop");
    expect(result.hinted).toEqual([]);
  });

  it("keeps a configured sandbox list but re-adds the required nano pair", async () => {
    stubs.sandboxed.add("sandy");

    const result = await resolveSkillVisibility(
      config({ forceLoaded: ["sandbox-agent-core"], hinted: [] }),
      "sandy",
      "sess",
      workspace,
    );

    const names = result.forceLoaded.map((s) => s.name);
    expect(names).toContain("sandbox-agent-core");
    expect(names).toContain("nano-hosting");
    expect(names).toContain("nano-todo");
    expect(names).not.toContain("nano-agent-security");
  });

  /**
   * PRESENT TRUTH, and a divergence from the stated intent. `prompt-config.ts`
   * says of the sandbox branch: "Hints stay empty because they leak platform
   * internals to the customer-facing LLM" -- but that only sets the DEFAULT to
   * `[]`. An explicit `skills.hinted` list in a sandboxed agent's
   * prompt-config.json is still used, and `resolveSkillVisibility` does not
   * clear the hint tier for a jailed agent the way it clears the discoverable
   * tier. The discoverable jail (the case above) is real; the hint jail is not.
   * Pinned as it stands so a deliberate change is visible; escalated to the
   * coordinator rather than fixed here, because closing it is a behaviour
   * change and needs its own commit and a ruling.
   */
  it("still renders an EXPLICITLY configured hint list to a jailed agent", async () => {
    stubs.sandboxed.add("sandy");

    const result = await resolveSkillVisibility(
      config({ forceLoaded: [], hinted: ["leak-me"] }),
      "sandy",
      "sess",
      workspace,
    );

    expect(result.hinted.map((s) => s.name)).toEqual(["leak-me"]);
  });

  it("never lets the global catalogue reach a jailed agent", async () => {
    stubs.sandboxed.add("sandy");
    stubs.searchIndex = [indexEntry("platform-internals")];
    const jailed = freshWorkspace(true);
    stubs.workspaceSkills.set(jailed, [indexEntry("own-pack", { isWorkspaceLocal: true })]);

    const result = await resolveSkillVisibility(config(), "sandy", "sess", jailed);

    expect(result.discoverable.map((s) => s.name)).toEqual(["own-pack"]);
  });

  it("shows a jailed agent with no workspace nothing at all", async () => {
    stubs.sandboxed.add("sandy");
    stubs.searchIndex = [indexEntry("platform-internals")];

    const result = await resolveSkillVisibility(config(), "sandy", "sess", undefined);

    expect(result.discoverable).toEqual([]);
  });

  it("resolves a jailed agent's bodies without a session key", async () => {
    stubs.sandboxed.add("sandy");

    await resolveSkillVisibility(config(), "sandy", "sess", workspace);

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

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", ws);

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

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", ws);

    expect(result.discoverable).toEqual([{ name: "shared", description: "project copy" }]);
  });

  it("makes discoverable the remainder of the merged index", async () => {
    stubs.searchIndex = [indexEntry("forced"), indexEntry("hint-me"), indexEntry("left-over")];
    stubs.sessionLoaded = ["forced"];

    const result = await resolveSkillVisibility(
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

    await resolveSkillVisibility(config(), BARE_AGENT, "sess", ws);
    await resolveSkillVisibility(config(), BARE_AGENT, "sess", ws);
    expect(stubs.workspaceDiscoveryCalls.filter((d) => d === ws)).toHaveLength(1);

    // A workspace with no skills/ dir costs one ENOENT stat and never discovers:
    // the cheap path every non-forged agent takes on every turn.
    const bare = freshWorkspace(false);
    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", bare);
    expect(stubs.workspaceDiscoveryCalls).not.toContain(bare);
    expect(result.discoverable).toEqual([]);
  });
});

describe("skills-visibility: hints", () => {
  it("never repeats a force-loaded name as a hint", async () => {
    stubs.searchIndex = [indexEntry("both")];
    stubs.sessionLoaded = ["both"];

    const result = await resolveSkillVisibility(
      config({ forceLoaded: [], hinted: ["both"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.forceLoaded.map((s) => s.name)).toEqual(["both"]);
    expect(result.hinted).toEqual([]);
  });

  it("renders a search-hidden child's description from the catalog", async () => {
    const childPath = configHomePath("skill-data", "skill-learning", "SKILL.md");
    stubs.catalogMeta.set("skill-learning", {
      description: "how to turn a lesson into a skill",
      emoji: "📚",
      path: childPath,
    });

    const result = await resolveSkillVisibility(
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

    const result = await resolveSkillVisibility(
      config({ forceLoaded: [], hinted: ["ghost"] }),
      BARE_AGENT,
      "sess",
      workspace,
    );

    expect(result.hinted).toEqual([
      {
        name: "ghost",
        description: "",
        path: configHomePath("skills", "ghost", "SKILL.md"),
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

    const result = await resolveSkillVisibility(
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

    const result = await resolveSkillVisibility(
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

    const result = await resolveSkillVisibility(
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

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", workspace);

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

    const result = await resolveSkillVisibility(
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

    const result = await resolveSkillVisibility(config(), BARE_AGENT, "sess", ws);

    expect(result.forceLoaded.map((s) => s.name)).toEqual(["noted"]);
    expect(JSON.stringify(result)).not.toContain("SHOULD_NEVER_REACH_THE_PROMPT");
  });
});

/**
 * `readSkillContent` has NO caller anywhere in the repository (census,
 * 2026-08-29): the last one was the prompt-builder's channel-skill injection,
 * which now goes through `resolveSkillWithContext`. It is pinned here rather
 * than left unpinned because its candidate list is the only remaining written
 * statement of the role-directory search order, and because a dead export that
 * the move deletes should be deleted deliberately, with a test to delete
 * alongside it, not quietly.
 */
describe("readSkillContent (dead export -- deletion candidate)", () => {
  function place(dir: string, name: string, marker: string): void {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "SKILL.md"), marker, "utf8");
  }

  it("walks workspace, the three role dirs, custom-skills, then the global dir", async () => {
    // One name per rung so the stat-validated file cache cannot blur the order.
    const ws = freshWorkspace(true);
    place(join(ws, "skills"), "rung-workspace", "WORKSPACE");
    place(configHomePath("skills-main"), "rung-main", "MAIN");
    place(configHomePath("skills-sandbox"), "rung-sandbox", "SANDBOX");
    place(configHomePath("skills-worker"), "rung-worker", "WORKER");
    place(getCustomSkillsDir(), "rung-custom", "CUSTOM");
    place(configHomePath("skills"), "rung-global", "GLOBAL");

    await expect(readSkillContent("rung-workspace", ws)).resolves.toBe("WORKSPACE");
    await expect(readSkillContent("rung-main", ws)).resolves.toBe("MAIN");
    await expect(readSkillContent("rung-sandbox", ws)).resolves.toBe("SANDBOX");
    await expect(readSkillContent("rung-worker", ws)).resolves.toBe("WORKER");
    await expect(readSkillContent("rung-custom", ws)).resolves.toBe("CUSTOM");
    await expect(readSkillContent("rung-global", ws)).resolves.toBe("GLOBAL");
    await expect(readSkillContent("rung-missing", ws)).resolves.toBeNull();
  });

  it("prefers the earlier rung when a name exists twice", async () => {
    const ws = freshWorkspace(true);
    place(join(ws, "skills"), "duplicated", "WORKSPACE");
    place(configHomePath("skills-main"), "duplicated", "MAIN");
    place(getCustomSkillsDir(), "duplicated", "CUSTOM");
    place(configHomePath("skills"), "duplicated", "GLOBAL");
    await expect(readSkillContent("duplicated", ws)).resolves.toBe("WORKSPACE");

    place(configHomePath("skills-main"), "role-over-custom", "MAIN");
    place(getCustomSkillsDir(), "role-over-custom", "CUSTOM");
    await expect(readSkillContent("role-over-custom")).resolves.toBe("MAIN");

    place(getCustomSkillsDir(), "custom-over-global", "CUSTOM");
    place(configHomePath("skills"), "custom-over-global", "GLOBAL");
    await expect(readSkillContent("custom-over-global")).resolves.toBe("CUSTOM");
  });

  it("delegates to the precedence chain when a context is supplied", async () => {
    const ws = freshWorkspace(true);
    place(join(ws, "skills"), "on-disk-too", "ON_DISK");

    await expect(
      readSkillContent("on-disk-too", ws, { agentId: BARE_AGENT, sessionKey: "sess" }),
    ).resolves.toBe("body of on-disk-too");
    expect(stubs.resolveCalls.at(-1)).toEqual({
      name: "on-disk-too",
      context: { agentId: BARE_AGENT, sessionKey: "sess", workspaceDir: ws },
    });

    // A context miss is a miss: there is no fall-back to the candidate walk.
    stubs.unresolvable.add("on-disk-too");
    await expect(
      readSkillContent("on-disk-too", ws, { agentId: BARE_AGENT }),
    ).resolves.toBeNull();
  });
});
