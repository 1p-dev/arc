import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * End-to-end coverage for the persistent instruction hierarchy in the real
 * prompt builder: site (`ALL-AGENTS.md`) -> project (`PROJECT-AGENTS.md`) ->
 * agent (`AGENTS.md`), rendered through the real `instruction-files.ts` and the
 * real stat-validated file cache against real files on disk.
 *
 * Only the runtime seam is mocked (path resolvers + the chat-to-project
 * relation), so heading text, ordering, missing-file behaviour, caching and
 * role coverage are all exercised for real.
 */

const state = vi.hoisted(() => ({
  stateDir: "",
  workspacesDir: "",
  sessionProjects: new Map<string, string>(),
  projectNames: new Map<string, string>(),
  projectLookupThrows: false,
  suppressBasePrompt: false,
  sandboxed: false,
  basePromptMode: "custom" as "custom" | "legacy",
  agentsFileEnabled: true,
}));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/canon/paths.js")>()),
  resolvePlayerOneConfigPath: () => nodePath.join(state.stateDir, "1p.json"),
  resolvePlayerOneStateDir: () => state.stateDir,
  resolvePlayerOneWorkspacesDir: () => state.workspacesDir,
  playerOneConfigHomePath: (...parts: string[]) => nodePath.join(state.stateDir, "config-home", ...parts),
}));

// `player-one/plugin-sdk/projects` was one seam over two runtime modules, and the
// moved instruction-files imports both DIRECTLY -- so this double had to split
// or it would have been inert. This suite names instruction-files only in prose,
// never in an import, which is why a consumer census does not find it.
vi.mock("../../runtime/src/instructions/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ALL_AGENTS_FILENAME: "ALL-AGENTS.md",
  PROJECT_AGENTS_FILENAME: "PROJECT-AGENTS.md",
  AGENT_INSTRUCTIONS_FILENAME: "AGENTS.md",
  hasMeaningfulInstructionContent: (fileName: string, raw: string) => {
    const noComments = raw.replace(/<!--[\s\S]*?-->/g, "");
    const base = fileName.replace(/\.md$/i, "");
    return noComments.replace(new RegExp(`^#\\s+${base}\\b.*$`, "mi"), "").trim().length > 0;
  },
  resolveAllAgentsFilePath: () => nodePath.join(state.stateDir, "ALL-AGENTS.md"),
  resolveProjectAgentsFilePath: (projectId: string) =>
    nodePath.join(state.stateDir, "projects", projectId, "PROJECT-AGENTS.md"),
}));

vi.mock("../../runtime/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionProjectId: (sessionKey: string) => {
    if (state.projectLookupThrows) throw new Error("player_one_db_unavailable");
    return state.sessionProjects.get(sessionKey) ?? "default";
  },
  getProject: (projectId: string) =>
    state.projectNames.has(projectId)
      ? { id: projectId, name: state.projectNames.get(projectId) }
      : null,
}));

vi.mock("../../runtime/src/agents/prompt-config/config.js", async (importOriginal) => ({
  // Spread the real module: the `player-one/plugin-sdk/player-one-prompt-config` seam
  // re-exports thirty-odd names from here, so a bare-object factory blanks
  // the seam for every other importer and the module fails to evaluate.
  ...(await importOriginal<typeof import("../../runtime/src/agents/prompt-config/config.js")>()),
  STANDARD_BOOTSTRAP_FILES: ["AGENTS.md", "ROLE.md"],
  FORCE_DISABLED_FILES: [],
  getPromptConfigCached: async () => ({
    basePrompt: { mode: state.basePromptMode },
    plugin: { appendText: "", jobContext: false, prependText: "", skillPreload: false },
  }),
  getEnabledCustomFiles: () => [],
  isBootstrapFileEnabled: (_config: unknown, name: string) =>
    name === "AGENTS.md" ? state.agentsFileEnabled : true,
  shouldSuppressBasePrompt: () => state.suppressBasePrompt,
  getCustomBasePrompt: () => "",
  arePromptCataloguesHidden: () => false,
  getCacheSharedSkillNames: () => ({ forceLoaded: new Set(), hinted: new Set() }),
}));

vi.mock("../../runtime/src/agents/prompt-config/roles.js", () => ({ resolveRoleHint: () => "general" }));
vi.mock("../../runtime/src/agents/registry/agent-workspace.js", () => ({
  resolveAgentWorkspaceDirSync: (agentId: string) =>
    nodePath.join(state.workspacesDir, agentId),
  resolveDefaultAgentId: () => "main",
}));
vi.mock("../../runtime/src/agents/skills/visibility-resolve.js", () => ({
  resolveSkillVisibility: async () => ({ forceLoaded: [], hinted: [], discoverable: [] }),
}));
vi.mock("../../runtime/src/agents/skills/resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/skills/resolution.js")>()),
  resolveSkillWithContext: async () => undefined,
}));
vi.mock("../../runtime/src/agents/tools/policy/turn-visibility.js", () => ({
  resolveToolVisibility: () => ({ forceLoaded: [], hinted: [], discoverable: [] }),
}));
vi.mock("../../runtime/src/config/agent-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/config/agent-files.js")>()), readAgentEntryFile: () => undefined }));
vi.mock("../../runtime/src/agents/prompt/tools-sections.js", () => ({
  buildHintedToolsSection: () => "",
  buildToolsetsSection: () => "",
}));
vi.mock("../../runtime/src/agents/prompt/skills-sections.js", () => ({
  buildCacheOrderedSkillSections: () => ({ shared: "", roleSpecific: "", agentSpecific: "" }),
  buildForceLoadedSection: () => "",
}));
vi.mock("../../runtime/src/agents/prompt/primary-memory.js", () => ({
  buildPrimaryMemoryReadSection: async () => "",
}));
vi.mock("../../runtime/src/jobs/orchestrator/disk-safeguard.js", () => ({
  readCachedDiskSafeguardStatus: async () => null,
}));
vi.mock("../../runtime/src/routing/prompt-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/routing/prompt-source.js")>()),
  detectPromptSource: () => "webchat",
}));
vi.mock("../../runtime/src/routing/session-key-channel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/routing/session-key-channel.js")>()),
  resolveGatewayChannelForPrompt: () => "webchat",
}));
vi.mock("../../runtime/src/sessions/surface-presence.js", () => ({
  // A bare factory, not importOriginal: this seam's real module reaches the
  // runtime's system-entry writer and, through it, the channel extensions,
  // which the plugin test lane cannot resolve. So every export is named here
  // with an inert default and the cases below override what they need.
  attachSurface: vi.fn(),
  refreshSurface: vi.fn(),
  detachSurface: vi.fn(),
  getActiveSurfaces: vi.fn(() => []),
  hasDynamicSurface: () => false,
  recordSurfaceChange: vi.fn(),
  buildSurfaceContext: () => "",
  RPC_ATTACHABLE_SURFACES: new Set(["webchat", "site-assist", "sidekick", "forge"]),
}));
vi.mock("../../runtime/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/voice/conversation-modes.js")>()),
  buildConversationModeContext: () => "",
}));
// One double, because both directives now come from one seam: a second
// vi.mock on the same specifier replaces the first, and the forge stubs would
// vanish silently.
vi.mock("../../runtime/src/agents/session-directives/forge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/session-directives/forge.js")>()),
  buildForgeSessionDirective: () => "",
  isForgeSession: () => false,
}));
vi.mock("../../runtime/src/agents/session-directives/flow-editor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/session-directives/flow-editor.js")>()),
  buildFlowEditorDirective: () => "",
  isFlowEditorSession: () => false,
}));
vi.mock("../../runtime/src/agents/tools/policy/failure-loop-tracker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/failure-loop-tracker.js")>()),
  consumeNotFoundWarning: () => null,
}));
vi.mock("../../runtime/src/workspaces/large-upload-tracker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/workspaces/large-upload-tracker.js")>()),
  hasPendingLargeUploads: () => false,
  getPendingLargeUploadsForDir: () => [],
  renderLargeUploadSection: () => "",
}));
vi.mock("../../runtime/src/flowdown/runtime/pending-asks-prompt.js", () => ({
  renderPendingAsksSection: () => "",
}));
vi.mock("../../runtime/src/update-gate/gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/update-gate/gate.js")>()), buildMainUpdateDirective: async () => "" }));
vi.mock("../../runtime/src/platform/build-info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/platform/build-info.js")>()),
  getPlayerOneBuildInfo: () => ({ version: "test", commit: "dev", builtAt: "unknown" }),
}));
vi.mock("../../runtime/src/platform/component-versions.js", () => ({
  buildComponentVersionsSection: () => "",
}));
vi.mock("../../runtime/src/agents/tools/registry/tool-schemas.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/registry/tool-schemas.js")>()),
  isCoordinatorAgent: () => false,
  isOrchestrationAgent: () => false,
}));
vi.mock("../../runtime/src/jobs/store/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/store/jobs.js")>()),
  listJobs: async () => [],
  saveJob: async () => undefined,
}));
vi.mock("../../runtime/src/jobs/store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/store/runs.js")>()),
  listRuns: async () => [],
  updateRun: async () => undefined,
}));
vi.mock("../../runtime/src/jobs/store/tasks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/store/tasks.js")>()),
  listTasks: async () => [],
}));
vi.mock("../../runtime/src/jobs/model/prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/model/prompt.js")>()),
  buildJobSystemPrompt: async () => "",
}));
vi.mock("../../runtime/src/jobs/model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/model/coordination-context.js")>()),
  buildCoordinatorContext: () => "",
  buildTaskWorkerContext: async () => "",
  ensureJobWorkspace: async () => undefined,
  ensureJobWorkspaceSelection: async () => ({ workspaces: [] }),
  escapeRegex: (value: string) => value,
  isActiveJob: () => false,
  readPlanFile: async () => "",
}));
vi.mock("../../runtime/src/orchestration/sandbox-constraints.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/orchestration/sandbox-constraints.js")>()),
  buildSandboxStatusLine: () => "",
}));
vi.mock("../../runtime/src/agents/pi-embedded-runner/turn-timing-hooks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/pi-embedded-runner/turn-timing-hooks.js")>()),
  recordPromptBuildPhase: () => undefined,
  turnTimingEnabled: () => false,
}));
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => state.sandboxed,
}));
vi.mock("../../runtime/src/agents/registry/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/registry/profiles.js")>()),
  getPreloadSkills: () => [],
}));

import { installPromptBuilderHook } from "../../runtime/src/agents/prompt/builder-hook.js";

type PromptResult = {
  systemPrompt?: string;
  appendSystemContext?: string;
  appendFinalSystemContext?: string;
};
type PromptHandler = (
  event: Record<string, unknown>,
  context: Record<string, unknown>,
) => Promise<PromptResult>;

function installPromptHandler(): PromptHandler {
  let handler: PromptHandler | undefined;
  installPromptBuilderHook({
    on: vi.fn((name: string, candidate: PromptHandler) => {
      if (name === "before_prompt_build") handler = candidate;
    }),
  } as never);
  if (!handler) throw new Error("before_prompt_build hook was not installed");
  return handler;
}

const SITE_HEADING = "## ALL-AGENTS.md — Site-wide instructions";
const PROJECT_HEADING = "## PROJECT-AGENTS.md — Project instructions";
const AGENT_HEADING = "## AGENTS.md — Agent instructions";

let fixtureRoot = "";

function writeSiteFile(content: string): string {
  const filePath = nodePath.join(state.stateDir, "ALL-AGENTS.md");
  fs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

function writeProjectFile(projectId: string, content: string): string {
  const filePath = nodePath.join(
    state.stateDir,
    "projects",
    projectId,
    "PROJECT-AGENTS.md",
  );
  fs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

function writeAgentFile(agentId: string, content: string): string {
  const filePath = nodePath.join(state.workspacesDir, agentId, "AGENTS.md");
  fs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

async function buildFor(
  agentId: string,
  sessionKey: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const result = await installPromptHandler()(
    { messages: [{ role: "user", content: "Hello" }] },
    { agentId, sessionKey, ...extra },
  );
  return [
    result.systemPrompt ?? "",
    result.appendSystemContext ?? "",
    result.appendFinalSystemContext ?? "",
  ].join("\n\n");
}

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "instruction-prompt-"));
  state.stateDir = nodePath.join(fixtureRoot, "state");
  state.workspacesDir = nodePath.join(fixtureRoot, "workspaces");
  fs.mkdirSync(state.stateDir, { recursive: true });
  fs.mkdirSync(state.workspacesDir, { recursive: true });
  state.sessionProjects = new Map();
  state.projectNames = new Map([
    ["default", "Default Project"],
    ["proj-alpha", "Alpha"],
    ["proj-beta", "Beta"],
  ]);
  state.projectLookupThrows = false;
  state.suppressBasePrompt = false;
  state.sandboxed = false;
  state.basePromptMode = "custom";
  state.agentsFileEnabled = true;
  // The prompt file cache lives on globalThis and outlives a test file.
  delete (globalThis as Record<string, unknown>).__playerOnePromptFileCache;
});

afterEach(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>).__playerOnePromptFileCache;
});

describe("instruction hierarchy ordering and headings", () => {
  it("renders site, then project, then agent, each under its own scope heading", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeSiteFile("Site rule: answer in British English.");
    writeProjectFile("proj-alpha", "Project rule: cite the Alpha runbook.");
    writeAgentFile("main", "Agent rule: sign off as Main.");

    const prompt = await buildFor("main", "agent:main:aa:1");

    const siteAt = prompt.indexOf(SITE_HEADING);
    const projectAt = prompt.indexOf(PROJECT_HEADING);
    const agentAt = prompt.indexOf(AGENT_HEADING);
    expect(siteAt).toBeGreaterThan(-1);
    expect(projectAt).toBeGreaterThan(siteAt);
    expect(agentAt).toBeGreaterThan(projectAt);

    expect(prompt).toContain("Applies to every agent on this Player One site.");
    expect(prompt).toContain('Applies to every agent and chat in the project "Alpha".');
    expect(prompt).toContain("Applies to you alone.");
    expect(prompt).toContain("Site rule: answer in British English.");
    expect(prompt).toContain("Project rule: cite the Alpha runbook.");
    expect(prompt).toContain("Agent rule: sign off as Main.");
  });

  it("divides the three scopes with the same rule the rest of the prompt uses", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeSiteFile("Site rule: answer in British English.");
    writeProjectFile("proj-alpha", "Project rule: cite the Alpha runbook.");
    writeAgentFile("main", "Agent rule: sign off as Main.");

    const prompt = await buildFor("main", "agent:main:aa:1");

    // Two rules for three scopes: every file boundary marked, none dangling.
    // Counted between the scope headings so a rule elsewhere in the prompt (or
    // inside an instruction file's own body) cannot pad the number.
    const hierarchy = prompt.slice(prompt.indexOf(SITE_HEADING), prompt.indexOf(AGENT_HEADING));
    expect(hierarchy.split("\n").filter((line) => line === "---")).toHaveLength(2);
  });

  it("shows each scope's resolved path", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    const sitePath = writeSiteFile("Site rule.");
    const projectPath = writeProjectFile("proj-alpha", "Project rule.");
    const agentPath = writeAgentFile("main", "Agent rule.");

    const prompt = await buildFor("main", "agent:main:aa:1");

    expect(prompt).toContain(`File: \`${sitePath}\``);
    expect(prompt).toContain(`File: \`${projectPath}\``);
    expect(prompt).toContain(`File: \`${agentPath}\``);
  });

  it("keeps the heading and path for a missing file and injects no content", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");

    const prompt = await buildFor("main", "agent:main:aa:1");

    expect(prompt).toContain(SITE_HEADING);
    expect(prompt).toContain(PROJECT_HEADING);
    expect(prompt).toContain(AGENT_HEADING);
    expect(prompt).toContain("not created yet");
    expect(prompt).toContain(nodePath.join(state.stateDir, "ALL-AGENTS.md"));
  });

  it("treats a comment-only or title-only file as adding nothing, and says it is empty", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeSiteFile("<!-- put site rules here -->\n");
    writeProjectFile("proj-alpha", "# PROJECT-AGENTS\n");

    const prompt = await buildFor("main", "agent:main:aa:1");

    expect(prompt).not.toContain("put site rules here");
    // Site and project exist but hold nothing; the agent file is absent.
    expect(prompt.split("currently empty").length - 1).toBe(2);
    expect(prompt.split("not created yet").length - 1).toBe(1);
  });

  it("truncates an oversized file with an explicit marker", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeSiteFile("A".repeat(30_000));

    const prompt = await buildFor("main", "agent:main:aa:1");

    // The cut is explicit and names the file: a line above the text says which
    // characters are missing, and a marker sits where they were (#859).
    expect(prompt).toContain(
      "Shown cut: ALL-AGENTS.md is 30,000 characters, over the 25,000-character limit for always-on instructions, " +
        "so characters 20,001 to 25,000 (5,000 characters) are left out of every prompt until it is shortened.",
    );
    expect(prompt).toContain("…[5,000 characters of ALL-AGENTS.md left out here (characters 20,001 to 25,000)");
  });

  it("omits the agent scope when its bootstrap toggle is off", async () => {
    state.agentsFileEnabled = false;
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeAgentFile("main", "Agent rule.");

    const prompt = await buildFor("main", "agent:main:aa:1");

    expect(prompt).toContain(SITE_HEADING);
    expect(prompt).not.toContain(AGENT_HEADING);
    expect(prompt).not.toContain("Agent rule.");
  });

  it("injects AGENTS.md exactly once", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeAgentFile("main", "Agent rule: sign off as Main.");

    const prompt = await buildFor("main", "agent:main:aa:1");

    expect(prompt.split("Agent rule: sign off as Main.").length - 1).toBe(1);
  });
});

describe("project resolution", () => {
  it("uses the authoritative chat-to-project relation, not the agent id", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-beta");
    writeProjectFile("proj-alpha", "Alpha rule.");
    writeProjectFile("proj-beta", "Beta rule.");

    const prompt = await buildFor("main", "agent:main:aa:1");

    expect(prompt).toContain("Beta rule.");
    expect(prompt).not.toContain("Alpha rule.");
  });

  it("loads the destination project's file on the next turn after a move", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeProjectFile("proj-alpha", "Alpha rule.");
    writeProjectFile("proj-beta", "Beta rule.");

    const before = await buildFor("main", "agent:main:aa:1");
    expect(before).toContain("Alpha rule.");

    state.sessionProjects.set("agent:main:aa:1", "proj-beta");
    const after = await buildFor("main", "agent:main:aa:1");
    expect(after).toContain("Beta rule.");
    expect(after).not.toContain("Alpha rule.");
  });

  it("falls back to Default Project for an unassigned keyed session", async () => {
    writeProjectFile("default", "Default project rule.");

    const prompt = await buildFor("main", "agent:main:aa:unassigned");

    expect(prompt).toContain('Applies to every agent and chat in the project "Default Project".');
    expect(prompt).toContain("Default project rule.");
  });

  it("loads the site file only when there is no session key", async () => {
    writeSiteFile("Site rule.");
    writeProjectFile("default", "Default project rule.");

    const prompt = await buildFor("main", "");

    expect(prompt).toContain(SITE_HEADING);
    expect(prompt).toContain("Site rule.");
    expect(prompt).not.toContain(PROJECT_HEADING);
    expect(prompt).not.toContain("Default project rule.");
  });

  it("fails closed to site-only when the project lookup is broken", async () => {
    state.projectLookupThrows = true;
    writeSiteFile("Site rule.");
    writeProjectFile("proj-alpha", "Alpha rule.");

    const prompt = await buildFor("main", "agent:main:aa:1");

    expect(prompt).toContain("Site rule.");
    expect(prompt).not.toContain(PROJECT_HEADING);
    expect(prompt).not.toContain("Alpha rule.");
  });
});

describe("freshness", () => {
  it("shows an edit on the very next turn", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeSiteFile("Original site rule.");

    const first = await buildFor("main", "agent:main:aa:1");
    expect(first).toContain("Original site rule.");

    writeSiteFile("Replaced site rule!!");

    const second = await buildFor("main", "agent:main:aa:1");
    expect(second).toContain("Replaced site rule!!");
    expect(second).not.toContain("Original site rule.");
  });

  it("shows a rewrite that keeps the same size and timestamp", async () => {
    // The exact case a stat-validated cache misses: identical byte length and
    // an mtime forced back to the previous value. These files are read fresh
    // every turn precisely so an operator edit can never be swallowed here.
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    const sitePath = writeSiteFile("Rule AAAA");
    const original = fs.statSync(sitePath);

    expect(await buildFor("main", "agent:main:aa:1")).toContain("Rule AAAA");

    writeSiteFile("Rule BBBB");
    fs.utimesSync(sitePath, original.atime, original.mtime);
    const rewritten = fs.statSync(sitePath);
    expect(rewritten.size).toBe(original.size);
    // utimesSync stores the Date at microsecond precision, so the read-back
    // can land either side of a millisecond boundary -- flooring both sides
    // only agrees when they round the same way. Assert indistinguishable at
    // the granularity a stat-validated cache keys on instead.
    expect(Math.abs(rewritten.mtimeMs - original.mtimeMs)).toBeLessThan(2);

    const second = await buildFor("main", "agent:main:aa:1");
    expect(second).toContain("Rule BBBB");
    expect(second).not.toContain("Rule AAAA");
  });

  it("picks up a file created after an earlier turn saw it missing", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");

    const first = await buildFor("main", "agent:main:aa:1");
    expect(first).toContain("not created yet");

    writeSiteFile("Written after the first turn.");

    const second = await buildFor("main", "agent:main:aa:1");
    expect(second).toContain("Written after the first turn.");
  });

  it("drops back to the missing-file line when the file is deleted", async () => {
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    const sitePath = writeSiteFile("Temporary rule.");
    expect(await buildFor("main", "agent:main:aa:1")).toContain("Temporary rule.");

    fs.rmSync(sitePath);

    const second = await buildFor("main", "agent:main:aa:1");
    expect(second).not.toContain("Temporary rule.");
    expect(second).toContain("not created yet");
  });
});

describe("role coverage", () => {
  const roles = [
    ["main", "agent:main:aa:1"],
    ["coordinator", "agent:coordinator:subagent:job-1-run-1"],
    ["coder", "agent:coder:subagent:task-9"],
    ["general", "agent:general:aa:2"],
    ["custom-helper", "agent:custom-helper:aa:3"],
    ["cron-runner", "cron:nightly:agent:cron-runner"],
  ] as const;

  it.each(roles)("includes the hierarchy for %s", async (agentId, sessionKey) => {
    state.sessionProjects.set(sessionKey, "proj-alpha");
    writeSiteFile("Site rule.");
    writeProjectFile("proj-alpha", "Project rule.");

    const prompt = await buildFor(agentId, sessionKey);

    expect(prompt).toContain(SITE_HEADING);
    expect(prompt).toContain(PROJECT_HEADING);
    expect(prompt).toContain(AGENT_HEADING);
    expect(prompt).toContain("Site rule.");
    expect(prompt).toContain("Project rule.");
  });

  it("excludes a sandboxed agent, which keeps only its own AGENTS.md", async () => {
    state.sandboxed = true;
    state.sessionProjects.set("agent:jailbot:aa:1", "proj-alpha");
    writeSiteFile("Site rule.");
    writeProjectFile("proj-alpha", "Project rule.");
    writeAgentFile("jailbot", "Jail rule: stay in your lane.");

    const prompt = await buildFor("jailbot", "agent:jailbot:aa:1");

    expect(prompt).not.toContain(SITE_HEADING);
    expect(prompt).not.toContain(PROJECT_HEADING);
    expect(prompt).not.toContain(AGENT_HEADING);
    expect(prompt).not.toContain("Site rule.");
    expect(prompt).not.toContain("Project rule.");
    expect(prompt).not.toContain(nodePath.join(state.stateDir, "ALL-AGENTS.md"));
    // Its own workspace file still reaches the prompt, once, as plain bootstrap.
    expect(prompt).toContain("## AGENTS.md");
    expect(prompt.split("Jail rule: stay in your lane.").length - 1).toBe(1);
  });

  it("still renders the hierarchy under the legacy base-prompt mode", async () => {
    state.basePromptMode = "legacy";
    state.sessionProjects.set("agent:main:aa:1", "proj-alpha");
    writeSiteFile("Site rule.");
    writeProjectFile("proj-alpha", "Project rule.");
    writeAgentFile("main", "Agent rule.");

    const prompt = await buildFor("main", "agent:main:aa:1");

    const siteAt = prompt.indexOf(SITE_HEADING);
    const projectAt = prompt.indexOf(PROJECT_HEADING);
    const agentAt = prompt.indexOf(AGENT_HEADING);
    expect(siteAt).toBeGreaterThan(-1);
    expect(projectAt).toBeGreaterThan(siteAt);
    expect(agentAt).toBeGreaterThan(projectAt);
  });

  it("excludes the engram agent, which owns a runtime-side prompt boundary", async () => {
    state.sessionProjects.set("agent:engram:aa:1", "proj-alpha");
    writeSiteFile("Site rule.");
    writeProjectFile("proj-alpha", "Project rule.");
    writeAgentFile("engram", "Engram-only rule.");

    const prompt = await buildFor("engram", "agent:engram:aa:1");

    expect(prompt).not.toContain(SITE_HEADING);
    expect(prompt).not.toContain(PROJECT_HEADING);
    expect(prompt).not.toContain(AGENT_HEADING);
    expect(prompt).not.toContain("Site rule.");
    expect(prompt).not.toContain("Project rule.");
    expect(prompt).toContain("Engram-only rule.");
  });

  it("excludes passthrough, whose base prompt stays suppressed", async () => {
    state.suppressBasePrompt = true;
    state.sessionProjects.set("agent:passthrough:aa:1", "proj-alpha");
    writeSiteFile("Site rule.");

    const result = await installPromptHandler()(
      { messages: [{ role: "user", content: "Hello" }] },
      { agentId: "passthrough", sessionKey: "agent:passthrough:aa:1" },
    );

    expect(result.systemPrompt).toBe(".");
    expect(result.appendFinalSystemContext).toBeUndefined();
  });
});
