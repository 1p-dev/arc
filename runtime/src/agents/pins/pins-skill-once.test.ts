import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, loadConfig, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import { SessionStore, type SessionEntry } from "../../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { OPERATOR_PINNER } from "../../sessions/session-pins.js";
import { loadSkill } from "../../sessions/session-skill-state.js";
import { recordCompactionEdge } from "../compaction-service.js";
import { clearPromptConfigCache, getDefaultConfig, promptCarriesLoadedSkills } from "../prompt-config/config.js";
import { resolveRoleHint } from "../prompt-config/roles.js";
import { resetSkillCatalogForTest } from "../skills/catalog/wiring.js";
import { livePromptCarried } from "../skills/prompt-carried.js";
import { clearWorkspaceSkillScanCache, resetSearchIndexForTest } from "../skills/sync.js";
import { createSkillsLoadTool } from "../skills/tools/load-tool.js";
import { resolveSkillVisibilityFromInputs } from "../skills/visibility.js";
import { createPinsHandlers, PINS_RPC_METHODS as M } from "./pins-rpc.js";
import { pinHandOver } from "./pins-service.js";

/**
 * A skill reaches the model's window once (operator, 2026-11-11).
 *
 * The window is the system prompt of the run in progress plus the tool results
 * since the last compaction. A pin keeps a skill in the prompt, rebuilt every
 * turn; a load puts it in a tool result. Both go through the real store, the
 * real `skills_load`, the real `pins.add` and the real prompt-side resolver, so
 * the one check they share (the hydration record) is what is under test.
 */

const KEY = "agent:main:subagent:worker";
const SKILLS = ["arc-manager", "arc-common"] as const;

let tempRoot = "";
let workspace = "";
let storePath = "";
const saved: Record<string, string | undefined> = {};

/** What the model holds: tool results since the last compaction, and the prompt of the run in progress. */
type Chat = { results: string[] };

function place(name: string, body = `# ${name} body\n`): string {
  const dir = path.join(workspace, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: The ${name} skill\n---\n\n${body}`, "utf8");
  return file;
}

/**
 * One run starting: its `skills_load` is built and its prompt is resolved from
 * the session as it stands, as the runtime does at a run's start.
 */
async function startRun(chat: Chat) {
  const tool = createSkillsLoadTool(() => [], workspace, "main", KEY);
  const visibility = await resolveSkillVisibilityFromInputs(
    {
      effective: { forceLoaded: [], hinted: [] },
      isSandbox: false,
      modeForced: [],
      searchIndex: [],
      discoverWorkspaceSkills: async () => [],
      discoverProjectSkills: async () => [],
      promptCarriedSkills: livePromptCarried({ agentId: "main", sessionKey: KEY, workspaceDir: workspace }),
    },
    "main",
    KEY,
    workspace,
  );
  const prompt = new Set(visibility.forceLoaded.map((skill) => skill.name));
  return {
    prompt,
    /** The text the prompt gives a skill. */
    promptText: (name: string) => visibility.forceLoaded.find((skill) => skill.name === name)?.content ?? "",
    /** Call `skills_load`; its result joins the chat as a tool result does. */
    async load(params: Record<string, unknown>): Promise<string> {
      const raw = await tool.execute("call", params);
      const result = typeof raw === "string" ? raw : JSON.stringify(raw);
      chat.results.push(result);
      return result;
    },
    /** How many times the skill's text is in this run's window. */
    copies(name: string): number {
      return chat.results.filter((result) => result.includes(`# ${name} body`)).length + (prompt.has(name) ? 1 : 0);
    },
  };
}

async function pin(name: string) {
  const respond = vi.fn();
  await createPinsHandlers()[M.add]?.({
    params: { sessionKey: KEY, kind: "skill", value: name },
    respond,
    client: { connect: { role: "operator", scopes: ["operator.admin"] } },
  } as never);
  const [ok, result] = respond.mock.calls[0] ?? [];
  expect(ok, JSON.stringify(result)).toBe(true);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
}

/** A compaction lands: the window loses every tool result, and the edge clears the record. */
async function compact(chat: Chat) {
  chat.results.length = 0;
  recordCompactionEdge({ sessionKey: KEY, operationId: "op-1", state: "completed" });
  await vi.waitFor(() => expect(SessionStore.get(storePath, KEY)?.hydrated).toBeUndefined());
}

beforeEach(async () => {
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pins-skill-once-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_HOME = tempRoot;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  workspace = path.join(tempRoot, ".1p", "workspaces", "main");
  fs.mkdirSync(path.join(workspace, "skills"), { recursive: true });
  for (const name of SKILLS) {
    place(name);
  }
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  const cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;
  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
  storePath = resolveDefaultSessionStorePath("main");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  await SessionStore.upsert(storePath, KEY, {
    sessionId: "s-worker",
    updatedAt: 1,
    compactionCount: 0,
    // The pin looks the skill up in the session's own workspace, as its runs do.
    spawnedWorkspaceDir: workspace,
  } as SessionEntry);
});

afterEach(() => {
  vi.restoreAllMocks();
  clearPromptConfigCache();
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("a pinned skill reaches the chat once", () => {
  it("a skill pinned and never loaded by hand is given at the next run, as before", async () => {
    const chat: Chat = { results: [] };
    await pin("arc-manager");
    // The run in progress when it was pinned does not carry it; the next does.
    const next = await startRun(chat);
    expect(next.prompt.has("arc-manager")).toBe(true);
    expect(next.copies("arc-manager")).toBe(1);
  });

  it("a skill loaded by hand and then pinned is not given again by the pin", async () => {
    const chat: Chat = { results: [] };
    const first = await startRun(chat);
    await first.load({ skills: [...SKILLS] });
    for (const name of SKILLS) {
      expect(first.copies(name)).toBe(1);
      await pin(name);
    }
    expect(first.copies("arc-manager")).toBe(1);

    const next = await startRun(chat);
    for (const name of SKILLS) {
      expect(next.prompt.has(name), name).toBe(false);
      expect(next.copies(name), name).toBe(1);
    }
  });

  it("a skill pinned and then loaded in the same run is delivered once, by the load", async () => {
    const chat: Chat = { results: [] };
    const first = await startRun(chat);
    await pin("arc-manager");
    // Pinned, but this run's prompt was built before: the text is not in the window yet.
    expect(first.copies("arc-manager")).toBe(0);
    const loaded = await first.load({ skill: "arc-manager" });
    expect(loaded).toContain("# arc-manager body");
    expect(first.copies("arc-manager")).toBe(1);

    const next = await startRun(chat);
    expect(next.prompt.has("arc-manager")).toBe(false);
    expect(next.copies("arc-manager")).toBe(1);
  });

  it("a skill pinned in an earlier run is not loaded again by hand: it is in the prompt", async () => {
    const chat: Chat = { results: [] };
    await pin("arc-manager");
    const next = await startRun(chat);
    expect(next.copies("arc-manager")).toBe(1);

    const loaded = await next.load({ skills: ["arc-manager", "arc-common"] });
    expect(loaded).not.toContain("# arc-manager body");
    expect(loaded).toContain("# arc-common body");
    expect(loaded).toContain("skipped, pinned to this session and already in your prompt: arc-manager");
    expect(next.copies("arc-manager")).toBe(1);
    expect(next.copies("arc-common")).toBe(1);
  });

  it("a skill unpinned during the run is still in that run's prompt, so a load skips it", async () => {
    const chat: Chat = { results: [] };
    await pin("arc-manager");
    const run = await startRun(chat);
    await SessionStore.update(storePath, KEY, async () => ({ loadedSkills: [] }));
    const loaded = await run.load({ skill: "arc-manager" });
    expect(loaded).not.toContain("# arc-manager body");
    expect(run.copies("arc-manager")).toBe(1);
    // The next run's prompt is built without it.
    const next = await startRun(chat);
    expect(next.prompt.has("arc-manager")).toBe(false);
  });

  describe("an agent whose prompt carries no loaded skills", () => {
    // The builder returns before its skills section for a suppressed base
    // prompt, custom prompt text and skill preload off (builder-hook.ts), so a
    // pinned skill is in such an agent's window only if a load put it there.
    function configure(change: (config: ReturnType<typeof getDefaultConfig>) => void) {
      const config = getDefaultConfig(resolveRoleHint("main"));
      change(config);
      fs.writeFileSync(path.join(workspace, "prompt-config.json"), JSON.stringify(config), "utf8");
      clearPromptConfigCache();
    }

    it.each([
      ["skill preload off", (config: ReturnType<typeof getDefaultConfig>) => (config.plugin.skillPreload = false)],
      [
        "a custom base prompt",
        (config: ReturnType<typeof getDefaultConfig>) => (config.basePrompt = { mode: "custom", customText: "Hi." }),
      ],
      [
        "a suppressed base prompt",
        (config: ReturnType<typeof getDefaultConfig>) => (config.basePrompt = { mode: "none" }),
      ],
    ])("a pinned skill is delivered by a load when the agent has %s", async (_case, change) => {
      configure(change);
      const chat: Chat = { results: [] };
      await pin("arc-manager");
      const run = await startRun(chat);
      const loaded = await run.load({ skill: "arc-manager" });
      expect(loaded).toContain("# arc-manager body");
    });

    it("knows which prompt configs carry them", () => {
      const config = getDefaultConfig(resolveRoleHint("main"));
      expect(promptCarriesLoadedSkills(config)).toBe(true);
      expect(promptCarriesLoadedSkills({ ...config, basePrompt: { mode: "none" } })).toBe(false);
      expect(promptCarriesLoadedSkills({ ...config, basePrompt: { mode: "custom", customText: "Hi." } })).toBe(false);
      // The builder reads empty custom text as no custom prompt.
      expect(promptCarriesLoadedSkills({ ...config, basePrompt: { mode: "custom", customText: "" } })).toBe(true);
      expect(promptCarriesLoadedSkills({ ...config, plugin: { ...config.plugin, skillPreload: false } })).toBe(false);
    });
  });

  describe("after a compaction that drops it", () => {
    it("a skill loaded by hand and pinned is given again by the prompt, once", async () => {
      const chat: Chat = { results: [] };
      const first = await startRun(chat);
      await first.load({ skills: [...SKILLS] });
      for (const name of SKILLS) {
        await pin(name);
      }
      const during = await startRun(chat);
      expect(during.copies("arc-manager")).toBe(1);

      await compact(chat);

      const after = await startRun(chat);
      for (const name of SKILLS) {
        expect(after.prompt.has(name), name).toBe(true);
        expect(after.copies(name), name).toBe(1);
      }
      // And a load by hand now adds nothing: the prompt has it again.
      const loaded = await after.load({ skill: "arc-manager" });
      expect(loaded).not.toContain("# arc-manager body");
      expect(after.copies("arc-manager")).toBe(1);
    });

    it("a compaction inside the run leaves the run's prompt as it was, so a load there is delivered", async () => {
      const chat: Chat = { results: [] };
      const first = await startRun(chat);
      await first.load({ skill: "arc-manager" });
      await pin("arc-manager");
      // The next run's prompt leaves it out: the chat holds the text.
      const run = await startRun(chat);
      expect(run.copies("arc-manager")).toBe(1);

      // A compaction lands mid-run and drops that text; the prompt was built before it.
      await compact(chat);
      expect(run.copies("arc-manager")).toBe(0);
      const loaded = await run.load({ skill: "arc-manager" });
      expect(loaded).toContain("# arc-manager body");
      expect(run.copies("arc-manager")).toBe(1);
    });
  });

  it("a skill edited since the chat took it is carried again, with its new text", async () => {
    const chat: Chat = { results: [] };
    const first = await startRun(chat);
    await first.load({ skill: "arc-manager" });
    await pin("arc-manager");
    place("arc-manager", "# arc-manager body\n\nThe rule that changed, with a few more words in it.\n");
    clearWorkspaceSkillScanCache();

    const next = await startRun(chat);
    expect(next.prompt.has("arc-manager")).toBe(true);
    expect(next.promptText("arc-manager")).toContain("The rule that changed");
  });

  describe("skills_load with persistent, which keeps a skill as a pin does", () => {
    it("keeps a skill the chat already holds without sending it again", async () => {
      const chat: Chat = { results: [] };
      const first = await startRun(chat);
      await first.load({ skill: "arc-manager" });
      expect(SessionStore.get(storePath, KEY)?.loadedSkills ?? []).toEqual([]);

      const kept = await first.load({ skill: "arc-manager", persistent: true });
      expect(kept).not.toContain("# arc-manager body");
      expect(kept).toContain("already in this chat in full");
      expect(first.copies("arc-manager")).toBe(1);
      expect(SessionStore.get(storePath, KEY)?.loadedSkills).toEqual(["arc-manager"]);

      const next = await startRun(chat);
      expect(next.copies("arc-manager")).toBe(1);
      await compact(chat);
      const after = await startRun(chat);
      expect(after.copies("arc-manager")).toBe(1);
      expect(after.prompt.has("arc-manager")).toBe(true);
    });

    it("on a first load delivers the text and keeps it, and the next prompt does not repeat it", async () => {
      const chat: Chat = { results: [] };
      const first = await startRun(chat);
      const loaded = await first.load({ skill: "arc-common", persistent: true });
      expect(loaded).toContain("# arc-common body");
      const next = await startRun(chat);
      expect(next.copies("arc-common")).toBe(1);
    });
  });

  // Arc's skills rewritten in three tiers (2026-11-17): seventeen became ten, and a session pinned to a retired
  // name, a start that names one and a load of one get the skill that holds its part now (RENAMED_SKILLS), still once.
  describe("a retired skill's name", () => {
    const held = () => SessionStore.get(storePath, KEY)?.loadedSkills;
    const ctx = () => ({
      cfg: loadConfig(),
      sessionKey: KEY,
      self: false,
      pinnedBy: OPERATOR_PINNER,
      ownerRuns: false,
      now: 1,
    });

    it("pinned now pins the skill it became, and nothing more beside that skill", async () => {
      await pin("arc-common");
      await pin("arc-worker");

      expect(held()).toEqual(["arc-common"]);
    });

    it("held from before the rename gives way when the skill it became is pinned", async () => {
      await loadSkill("main", KEY, "arc-worker");

      await pin("arc-common");

      expect(held()).toEqual(["arc-common"]);
    });

    it("named beside its successor by a start is weighed and pinned as one skill", async () => {
      // Twice this is past the 150 KB a session may hold; once it is not.
      place("arc-common", `# arc-common body\n\n${"A line of the shared skill.\n".repeat(3_000)}`);

      const added = await pinHandOver(ctx(), { skills: ["arc-worker", "arc-common", "arc-deep-dive"] });

      expect(added, JSON.stringify(added)).toMatchObject({ ok: true });
      expect(held()).toEqual(["arc-common"]);
    });

    it("held from before the rename is given as the skill it became, and a load of that skill sends nothing more", async () => {
      await loadSkill("main", KEY, "arc-worker");
      const chat: Chat = { results: [] };

      const run = await startRun(chat);
      expect(run.prompt.has("arc-worker")).toBe(false);
      expect(run.copies("arc-common")).toBe(1);
      const loaded = await run.load({ skill: "arc-common" });
      expect(loaded).not.toContain("# arc-common body");
      expect(run.copies("arc-common")).toBe(1);
    });

    it("loaded by hand while the prompt carries the skill it became sends nothing more", async () => {
      await pin("arc-manager");
      const chat: Chat = { results: [] };

      const run = await startRun(chat);
      const loaded = await run.load({ skill: "arc-hand-down" });

      expect(loaded).not.toContain("# arc-manager body");
      expect(run.copies("arc-manager")).toBe(1);
    });

    it("named twice over in one load gives the skill they became once", async () => {
      const chat: Chat = { results: [] };

      const run = await startRun(chat);
      const loaded = await run.load({ skills: ["arc-worker", "arc-deep-dive", "arc-common"] });

      expect(loaded.split("# arc-common body")).toHaveLength(2);
      expect(loaded).not.toContain("missed:");
    });

    it("is the operator's own skill while one still answers to it", async () => {
      place("arc-worker");
      await pin("arc-worker");

      expect(held()).toEqual(["arc-worker"]);
      expect((await startRun({ results: [] })).prompt.has("arc-worker")).toBe(true);
    });
  });
});
