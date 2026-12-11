import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { loadSessionEntry } from "../gateway/session-utils.js";

/**
 * `teammate` start's hand-over on a real (tiny) store: everything the creator
 * hands the new session is on its row before its first turn runs, so its
 * first model call has the skills in its prompt, the tools in its tool list
 * and the files and texts in its `pinned-files` entry. The start runs the
 * hand-over before it delivers the first message (`team-chat/runtime.hand-over.test.ts`).
 */

const rootMock = vi.hoisted(() => vi.fn());
vi.mock("../sessions/pinned-files-root.js", () => ({ resolvePinnedFilesRoot: rootMock }));
const allowlistMock = vi.hoisted(() => vi.fn());
vi.mock("./tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/policy/allowlist.js")>()),
  readAgentToolAllowlist: allowlistMock,
}));

const { applySessionHandOver } = await import("./session-hand-over-apply.js");
const { recordPluginTool } = await import("./tools/registry/catalog.js");
const { preparePinnedFiles } = await import("./pi-embedded-runner/pinned-files-context.js");

const CREATOR = "agent:main:subagent:lead";
const NEW = "agent:worker:subagent:a2a-new";

let tempRoot = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;

function seed(stateDir: string, agentId: string, rows: Record<string, Partial<SessionEntry>>): void {
  const dir = path.join(stateDir, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows), "utf8");
}

async function setUp(newRow: Partial<SessionEntry> = {}) {
  const stateDir = path.join(tempRoot, "state");
  seed(stateDir, "main", { [CREATOR]: { sessionId: "s-lead", updatedAt: 1, label: "lead" } });
  seed(stateDir, "worker", { [NEW]: { sessionId: "s-new", updatedAt: 1, spawnedBy: CREATOR, ...newRow } });
  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
}

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-hand-over-apply-")));
  const stateDir = path.join(tempRoot, "state");
  const workspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(path.join(workspace, "arc"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "arc", "DIRECTIVE.md"), "Write the release notes.\n");
  fs.writeFileSync(path.join(workspace, "arc", "PLAN.md"), "p".repeat(70 * 1024));
  // The worker agent's own workspace skill, found by the lookup skills_load makes.
  const skill = path.join(stateDir, "workspace-worker", "skills", "delegate");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: delegate\ndescription: Hand work down.\n---\n\nHand it down.\n",
  );
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
  } as PlayerOneConfig;
  rootMock.mockReset();
  rootMock.mockReturnValue({ ok: true, root: workspace });
  allowlistMock.mockReset();
  allowlistMock.mockResolvedValue(null);
  for (const name of ["journal", "timer", "teammate", "oc_subagents", "pins", "oc_cron"]) {
    recordPluginTool({ name, description: `The ${name} tool.` });
  }
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const handOver = (value: Parameters<typeof applySessionHandOver>[0]["handOver"]) =>
  applySessionHandOver({ cfg, sessionKey: NEW, handOver: value, pinnedBy: CREATOR, caller: "test" });

describe("teammate start's hand-over", () => {
  it("skills and tools pinned at start are loaded before the first model call, with the files and texts, all as the creator's", async () => {
    await setUp();
    const applied = await handOver({
      pinnedFiles: ["arc/DIRECTIVE.md"],
      pinnedText: ["Keep notes in arc/work/writer."],
      skills: ["delegate"],
      tools: ["arc"],
    });

    expect(applied).toEqual({ ok: true });
    const entry = loadSessionEntry(NEW).entry;
    expect(entry?.loadedSkills).toEqual(["delegate"]);
    // An agent with no policy holds both of the teammate pair the toolset
    // names, and a session another started takes teammate_send of the two.
    expect(entry?.loadedTools).toEqual([
      "journal",
      "oc_subagents",
      "timer",
      "pins",
      "teammate_send",
      "lock",
      "division_rename",
    ]);
    expect(new Set(entry?.pins?.map((pin) => JSON.stringify(pin.by)))).toEqual(
      new Set([JSON.stringify({ sessionKey: CREATOR, label: "lead" })]),
    );
    expect(entry?.pins?.map((pin) => pin.kind)).toEqual([
      "file",
      "text",
      "skill",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
    ]);
    // The first model call's entry carries both, as the manager's.
    const prepared = await preparePinnedFiles({ cfg, sessionKey: NEW, entry });
    expect(prepared?.text).toContain("Write the release notes.");
    expect(prepared?.text).toMatch(
      /<pinned-note id="text:[0-9a-f]{8}" by="your manager">\nKeep notes in arc\/work\/writer\./,
    );
  });

  it("a tool named on its own that cannot be loaded fails the start, naming why in the new session's terms", async () => {
    await setUp();
    const applied = await handOver({ tools: ["journal", "oc_cron"] });

    expect(applied).toMatchObject({ ok: false });
    expect(!applied.ok && applied.message).toContain("oc_cron was not loaded");
    expect(!applied.ok && applied.message).toContain("that session's runs do not carry the operator's authority");
    expect(!applied.ok && applied.message).not.toContain("hand the work to the owner");
    expect(!applied.ok && applied.message).toMatch(/No session was created\.$/);
  });

  // Review of pins, should-fix 1: a toolset behaves as tools_load treats it.
  it("a toolset loads what the agent may have, and the start names the tools it left out", async () => {
    await setUp();
    allowlistMock.mockResolvedValue(new Set(["journal", "oc_subagents", "timer", "pins", "lock", "division_rename"]));
    const applied = await handOver({ tools: ["arc"] });

    expect(applied).toMatchObject({ ok: true, toolsNotLoaded: [{ name: "teammate" }, { name: "teammate_send" }] });
    expect(loadSessionEntry(NEW).entry?.loadedTools).toEqual([
      "journal",
      "oc_subagents",
      "timer",
      "pins",
      "lock",
      "division_rename",
    ]);
  });

  // A coding agent holds teammate_send in place of teammate. Started with the
  // arc toolset it must be able to report, and its manager must not be told
  // that teammate was left out and is the operator's to add.
  it("a toolset equips a coding agent with teammate_send, and the start names nothing as left out", async () => {
    await setUp();
    allowlistMock.mockResolvedValue(
      new Set(["journal", "oc_subagents", "timer", "pins", "teammate_send", "lock", "division_rename"]),
    );
    const applied = await handOver({ tools: ["arc"] });

    expect(applied).toEqual({ ok: true });
    expect(loadSessionEntry(NEW).entry?.loadedTools).toEqual([
      "journal",
      "oc_subagents",
      "timer",
      "pins",
      "teammate_send",
      "lock",
      "division_rename",
    ]);
  });

  // THE CONTROL: for an agent with teammate, the toolset loads what it loaded
  // before teammate_send joined it, and names nothing as left out.
  it("a toolset loads teammate for an agent that holds it, and the start says nothing of teammate_send", async () => {
    await setUp();
    allowlistMock.mockResolvedValue(
      new Set(["journal", "oc_subagents", "timer", "pins", "teammate", "lock", "division_rename"]),
    );
    const applied = await handOver({ tools: ["arc"] });

    expect(applied).toEqual({ ok: true });
    expect(loadSessionEntry(NEW).entry?.loadedTools).toEqual([
      "journal",
      "teammate",
      "oc_subagents",
      "timer",
      "pins",
      "lock",
      "division_rename",
    ]);
  });

  it("a toolset that does not exist fails the start", async () => {
    await setUp();
    const applied = await handOver({ tools: ["no-such-toolset"] });
    expect(!applied.ok && applied.message).toContain("no-such-toolset was not loaded");
  });

  it("a skill the new session's agent cannot see fails the start", async () => {
    await setUp();
    const applied = await handOver({ skills: ["no-such-skill-zz"] });
    expect(!applied.ok && applied.message).toContain("No skill named");
  });

  it("files and texts past 150 KB fail the start", async () => {
    await setUp();
    const applied = await handOver({
      pinnedFiles: ["arc/PLAN.md"],
      pinnedText: ["t".repeat(60 * 1024), "u".repeat(30 * 1024)],
    });
    expect(!applied.ok && applied.message).toContain("past the 150 KB a session may hold");
    expect(!applied.ok && applied.message).toContain("Pin fewer or shorter files, texts and skills");
    expect(!applied.ok && applied.message).toMatch(/No session was created\.$/);
    expect(loadSessionEntry(NEW).entry?.pins).toBeUndefined();
  });

  // Operator, 2026-11-10: skills count towards the 150 KB with the files and texts.
  it("a skill counts with the files and texts: past 150 KB together fails the start, and nothing is loaded", async () => {
    await setUp();
    const handbook = path.join(tempRoot, "state", "workspace-worker", "skills", "handbook");
    fs.mkdirSync(handbook, { recursive: true });
    fs.writeFileSync(
      path.join(handbook, "SKILL.md"),
      `---\nname: handbook\ndescription: Everything.\n---\n\n${"h".repeat(85 * 1024)}\n`,
    );
    const applied = await handOver({ pinnedFiles: ["arc/PLAN.md"], skills: ["handbook"] });
    expect(!applied.ok && applied.message).toContain("past the 150 KB a session may hold");
    expect(!applied.ok && applied.message).toContain("skill handbook");
    expect(loadSessionEntry(NEW).entry?.pins).toBeUndefined();
    expect(loadSessionEntry(NEW).entry?.loadedSkills).toBeUndefined();
  });

  // Review of pins, should-fix 6: the creator is warned as a pins add would warn it.
  it("files and texts past 64 KB come back with the warning, and are pinned", async () => {
    await setUp();
    const applied = await handOver({ pinnedFiles: ["arc/PLAN.md"] });
    expect(applied).toMatchObject({ ok: true, warning: expect.stringContaining("past 64 KB") });
    expect(loadSessionEntry(NEW).entry?.pins).toHaveLength(1);
  });

  it("a file that cannot be read fails the start", async () => {
    await setUp();
    const applied = await handOver({ pinnedFiles: ["arc/GONE.md"] });

    expect(applied).toEqual({
      ok: false,
      message: `"arc/GONE.md" is not in the session's workspace or its project's workspace. No session was created.`,
    });
  });

  // Arc lane B review, finding 4: a CLI-backed turn never passes through the
  // attempt that delivers pinned files and texts.
  it.each(["claude-cli", "codex-cli"])(
    "refuses files and texts for a session on a CLI-backed model (%s)",
    async (provider) => {
      await setUp({ modelProvider: provider, model: "some-model" });
      const applied = await handOver({ pinnedText: ["x"] });

      expect(!applied.ok && applied.message).toContain(`CLI-backed model (${provider})`);
      expect(loadSessionEntry(NEW).entry?.pins).toBeUndefined();
    },
  );

  it("still hands skills alone to a CLI-backed session", async () => {
    await setUp({ modelProvider: "claude-cli", model: "some-model" });
    expect(await handOver({ skills: ["delegate"] })).toEqual({ ok: true });
    expect(loadSessionEntry(NEW).entry?.loadedSkills).toEqual(["delegate"]);
  });

  it("a coding-harness session takes no files or texts: its turns never pass through what delivers them", async () => {
    await setUp({ acp: { state: "idle" } as SessionEntry["acp"] });
    const applied = await handOver({ pinnedFiles: ["arc/DIRECTIVE.md"] });

    expect(!applied.ok && applied.message).toContain("coding-harness session");
  });

  // Skills tell a session to write files by full path, so it pins them by full path.
  describe("a file named by its full path", () => {
    const full = (...parts: string[]) => path.join(tempRoot, "workspace", ...parts);

    it("inside the session's workspace is pinned in its relative form, and read from there", async () => {
      await setUp();
      const applied = await handOver({ pinnedFiles: [full("arc", "DIRECTIVE.md")] });

      expect(applied).toEqual({ ok: true });
      const entry = loadSessionEntry(NEW).entry;
      expect(entry?.pins?.map((pin) => pin.value)).toEqual(["arc/DIRECTIVE.md"]);
      expect((await preparePinnedFiles({ cfg, sessionKey: NEW, entry }))?.text).toContain("Write the release notes.");
    });

    it("the same file named by its full path and its relative path is one pin", async () => {
      await setUp();
      const applied = await handOver({ pinnedFiles: [full("arc", "DIRECTIVE.md"), "arc/DIRECTIVE.md"] });

      expect(applied).toEqual({ ok: true });
      expect(loadSessionEntry(NEW).entry?.pins).toHaveLength(1);
    });

    it("outside the workspace is refused, naming it and what to do, and nothing is pinned", async () => {
      await setUp();
      fs.writeFileSync(path.join(tempRoot, "outside.md"), "Not for the session.\n");
      const outside = path.join(tempRoot, "outside.md");
      const applied = await handOver({ pinnedFiles: ["arc/DIRECTIVE.md", outside] });

      expect(applied).toEqual({
        ok: false,
        message: `${JSON.stringify(outside)} is absolute and outside the session's workspace and its project's workspace: name it relative to the workspace. No session was created.`,
      });
      expect(loadSessionEntry(NEW).entry?.pins).toBeUndefined();
    });

    it("a path that climbs out of the workspace after its folder is refused, though it starts inside", async () => {
      await setUp();
      const applied = await handOver({ pinnedFiles: [`${full("arc")}/../../outside.md`] });

      expect(!applied.ok && applied.message).toContain('has an empty, "." or ".." segment');
      expect(loadSessionEntry(NEW).entry?.pins).toBeUndefined();
    });

    // Counted once: two spellings of an 80 KB file would be 160 KB, past the 150 KB a session may hold.
    it("the same file named both ways is weighed once", async () => {
      await setUp();
      fs.writeFileSync(full("arc", "BIG.md"), "b".repeat(80 * 1024));
      const applied = await handOver({ pinnedFiles: [full("arc", "BIG.md"), "arc/BIG.md"] });

      expect(applied).toMatchObject({ ok: true, warning: expect.stringContaining("past 64 KB") });
      expect(loadSessionEntry(NEW).entry?.pins).toHaveLength(1);
    });

    it("a text that starts with a slash is not a path, and stays as written", async () => {
      await setUp();
      const applied = await handOver({
        pinnedFiles: [full("arc", "DIRECTIVE.md")],
        pinnedText: ["/etc is not a path here."],
      });

      expect(applied).toEqual({ ok: true });
      expect(loadSessionEntry(NEW).entry?.pins?.map((pin) => pin.value)).toEqual([
        "arc/DIRECTIVE.md",
        "/etc is not a path here.",
      ]);
    });

    it("is refused for a session that runs in a sandbox, as any file is", async () => {
      await setUp();
      rootMock.mockReturnValue({ ok: false, reason: "sandboxed" });
      const applied = await handOver({ pinnedFiles: [full("arc", "DIRECTIVE.md")] });

      expect(!applied.ok && applied.message).toContain("session that runs in a sandbox");
    });

    it("a relative path is stored as written", async () => {
      await setUp();
      await handOver({ pinnedFiles: ["arc/DIRECTIVE.md"] });

      expect(loadSessionEntry(NEW).entry?.pins?.map((pin) => pin.value)).toEqual(["arc/DIRECTIVE.md"]);
    });

    it("is refused for a session with no workspace to read from, as any file is", async () => {
      await setUp();
      rootMock.mockReturnValue({ ok: false, reason: "no-workspace" });
      const applied = await handOver({ pinnedFiles: [full("arc", "DIRECTIVE.md")] });

      expect(!applied.ok && applied.message).toContain("the session has no workspace");
    });
  });

  // Skills run A2 (2026-11-17): a management chat's own workspace is not its project's, and the arc's folder is in
  // the project's. A start pins from either, by the relative or the full path, and from nothing else.
  describe("a file in the project's workspace, beside the session's own", () => {
    const projectDir = () => path.join(tempRoot, "project-workspace");
    const elsewhereDir = () => path.join(tempRoot, "another-project-workspace");

    async function inAProject() {
      await setUp();
      fs.mkdirSync(path.join(projectDir(), "choir-arc"), { recursive: true });
      fs.writeFileSync(path.join(projectDir(), "choir-arc", "ARC.md"), "The arc.\n");
      fs.mkdirSync(path.join(elsewhereDir(), "choir-arc"), { recursive: true });
      fs.writeFileSync(path.join(elsewhereDir(), "choir-arc", "SECRET.md"), "Not this project's.\n");
      fs.symlinkSync(
        path.join(elsewhereDir(), "choir-arc", "SECRET.md"),
        path.join(projectDir(), "choir-arc", "LINK.md"),
      );
      rootMock.mockReturnValue({ ok: true, root: path.join(tempRoot, "workspace"), also: [projectDir()] });
    }

    it("pins by its relative path, and is read from there", async () => {
      await inAProject();
      expect(await handOver({ pinnedFiles: ["choir-arc/ARC.md"] })).toEqual({ ok: true });

      const entry = loadSessionEntry(NEW).entry;
      expect(entry?.pins?.map((pin) => pin.value)).toEqual(["choir-arc/ARC.md"]);
      expect((await preparePinnedFiles({ cfg, sessionKey: NEW, entry }))?.text).toContain("The arc.");
    });

    it("pins by its full path, stored in the relative form", async () => {
      await inAProject();
      expect(await handOver({ pinnedFiles: [path.join(projectDir(), "choir-arc", "ARC.md")] })).toEqual({ ok: true });

      expect(loadSessionEntry(NEW).entry?.pins?.map((pin) => pin.value)).toEqual(["choir-arc/ARC.md"]);
    });

    it("a file in another project's workspace is refused, by either name, and nothing is pinned", async () => {
      await inAProject();
      const byFullPath = await handOver({ pinnedFiles: [path.join(elsewhereDir(), "choir-arc", "SECRET.md")] });
      const byRelativePath = await handOver({ pinnedFiles: ["choir-arc/SECRET.md"] });

      expect(!byFullPath.ok && byFullPath.message).toContain(
        "outside the session's workspace and its project's workspace",
      );
      expect(!byRelativePath.ok && byRelativePath.message).toContain(
        "is not in the session's workspace or its project's workspace",
      );
      expect(loadSessionEntry(NEW).entry?.pins).toBeUndefined();
    });

    it("a link in the project's workspace is refused, though what it points at exists", async () => {
      await inAProject();
      const applied = await handOver({ pinnedFiles: ["choir-arc/LINK.md"] });

      expect(!applied.ok && applied.message).toContain("not a link, and not a protected file");
      expect(loadSessionEntry(NEW).entry?.pins).toBeUndefined();
    });
  });

  it("an empty hand-over writes nothing", async () => {
    await setUp();
    expect(await handOver({})).toEqual({ ok: true });
    expect(loadSessionEntry(NEW).entry?.pins).toBeUndefined();
  });
});
