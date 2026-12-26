/**
 * A chat on a coding harness gets the text of the skills its agent has.
 *
 * Arc's system prompt carries an agent's always-on and pinned skills in an Arc
 * chat, so `skills_load` skips them there. A harness is never sent that prompt,
 * so the same load gives it the text. Real store, real prompt config, real
 * `skills_load` and `skills_search`; only the chat's row differs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../../config/config.js";
import { SessionStore, type SessionEntry } from "../../../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../../../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../../config/sessions/sessions-db.js";
import type { SessionAcpMeta } from "../../../config/sessions/types.js";
import { closePlayerOneDb } from "../../../player-one-db/database.js";
import { runHarnessSearch } from "../../../search/harness-search.js";
import { loadSkill } from "../../../sessions/session-skill-state.js";
import { clearPromptConfigCache, getDefaultConfig, PROMPT_CONFIG_FILENAME } from "../../prompt-config/config.js";
import { resolveRoleHint } from "../../prompt-config/roles.js";
import { resetSkillCatalogForTest } from "../catalog/wiring.js";
import { clearWorkspaceSkillScanCache, resetSearchIndexForTest } from "../sync.js";
import { createSkillsLoadTool } from "./load-tool.js";
import { createSkillsSearchTool } from "./search-tool.js";

const ARC_CHAT = "agent:analyst:web:arc";
/** A harness chat known by its row, as an ordinary agent's is. */
const HARNESS_CHAT = "agent:analyst:web:harness";
/** A harness chat known by its key. */
const ACP_CHAT = "agent:analyst:acp:4f1c";

const ACP_META: SessionAcpMeta = {
  backend: "arc",
  agent: "claude",
  runtimeSessionName: "analyst",
  mode: "persistent",
  state: "idle",
  lastActivityAt: 1,
};

let tempRoot = "";
let workspace = "";
const saved: Record<string, string | undefined> = {};

function place(root: string, name: string): void {
  const dir = path.join(root, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: The ${name} skill\n---\n\n# ${name} body\n`,
    "utf8",
  );
}

async function load(sessionKey: string, params: Record<string, unknown>): Promise<string> {
  const result = await createSkillsLoadTool(() => [], workspace, "analyst", sessionKey).execute("call", params);
  return typeof result === "string" ? result : JSON.stringify(result);
}

beforeEach(async () => {
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "load-harness-chat-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_HOME = tempRoot;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  const workspaces = path.join(tempRoot, ".1p", "workspaces");
  workspace = path.join(workspaces, "analyst");
  place(workspace, "house-rules");
  place(workspace, "report-layout");
  place(workspace, "nano-misc");
  place(workspace, "nano-boundaries");
  place(path.join(workspaces, "writer"), "writer-only");

  const config = getDefaultConfig(resolveRoleHint("analyst"));
  config.skills = { forceLoaded: ["house-rules"], hinted: [] };
  fs.writeFileSync(path.join(workspace, PROMPT_CONFIG_FILENAME), JSON.stringify(config), "utf8");
  clearPromptConfigCache();
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  clearConfigCache();
  await writeConfigFile({
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "analyst", workspace }, { id: "writer" }] },
  } as PlayerOneConfig);
  clearConfigCache();

  const storePath = resolveDefaultSessionStorePath("analyst");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const row = { updatedAt: 1, compactionCount: 0, spawnedWorkspaceDir: workspace };
  await SessionStore.upsert(storePath, ARC_CHAT, { ...row, sessionId: "s-arc" } as SessionEntry);
  await SessionStore.upsert(storePath, HARNESS_CHAT, { ...row, sessionId: "s-row", acp: ACP_META } as SessionEntry);
  await SessionStore.upsert(storePath, ACP_CHAT, { ...row, sessionId: "s-key", acp: ACP_META } as SessionEntry);
});

afterEach(() => {
  clearPromptConfigCache();
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  closeSessionsDb();
  closePlayerOneDb();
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

describe("skills_load in a chat on a coding harness", () => {
  it.each([HARNESS_CHAT, ACP_CHAT])("gives the text of the agent's always-on skill in %s", async (chat) => {
    expect(await load(chat, { skill: "house-rules" })).toContain("# house-rules body");
    expect(await load(chat, { skill: "house-rules", preview: true })).toContain("# house-rules body");
  });

  it("gives a skill again when asked again, since the harness may have compacted", async () => {
    await load(HARNESS_CHAT, { skill: "report-layout" });
    expect(await load(HARNESS_CHAT, { skill: "report-layout" })).toContain("# report-layout body");
  });

  it("gives the text of a skill pinned to the chat", async () => {
    await loadSkill("analyst", HARNESS_CHAT, "report-layout");
    expect(await load(HARNESS_CHAT, { skill: "report-layout" })).toContain("# report-layout body");
  });

  it("says a persistent load is to be asked for again after the harness compacts", async () => {
    const answer = await load(HARNESS_CHAT, { skill: "report-layout", persistent: true });
    expect(answer).toContain("# report-layout body");
    expect(answer).toContain("load a skill again after the harness compacts");
    expect(answer).not.toContain("rebuilt into the system prompt");
    expect(await load(ARC_CHAT, { skill: "report-layout", persistent: true })).toContain(
      "rebuilt into the system prompt on every future turn",
    );
  });

  it("finds the agent's always-on skill with skills_search", async () => {
    const names = async (chat: string) => {
      const found = await createSkillsSearchTool(workspace, "analyst", chat).execute("call", { query: "house rules" });
      return ((found as { results?: Array<{ name: string }> }).results ?? []).map((skill) => skill.name);
    };
    expect(await names(HARNESS_CHAT)).toContain("house-rules");
    expect(await names(ARC_CHAT)).not.toContain("house-rules");
  });

  it("does not give a skill written for Arc's own prompt, says why, and gives another nano skill", async () => {
    const reason =
      "not given: written for chats on Arc's own prompt, and this chat runs on a coding harness: nano-misc";
    expect(await load(HARNESS_CHAT, { skill: "nano-misc" })).toBe(reason);
    expect(await load(ACP_CHAT, { skill: "nano-misc", preview: true })).toBe(reason);

    const both = await load(HARNESS_CHAT, { skills: ["nano-misc", "nano-boundaries"] });
    expect(both).toContain("# nano-boundaries body");
    expect(both).toContain(reason);
    expect(both).not.toContain("# nano-misc body");
    // The same agent's Arc chat holds it in its prompt, and is told that.
    expect(await load(ARC_CHAT, { skill: "nano-misc" })).toBe("skipped, base prompt loaded: nano-misc");
  });

  it.each(["skills_search", "context_search"])("%s offers what the chat can load, and no other", async (tool) => {
    const offered = async (query: string): Promise<string> => {
      if (tool === "skills_search") {
        return JSON.stringify(
          await createSkillsSearchTool(workspace, "analyst", HARNESS_CHAT).execute("call", { query }),
        );
      }
      const { text } = await runHarnessSearch(
        { kind: "session", agentId: "analyst", sessionKey: HARNESS_CHAT },
        {
          keywords: query,
          raw: true,
          providers: { fold: 0, fts5: 0, flows: 0, triggers: 0, tools: 0, forge_templates: 0, agents: 0 },
        },
      );
      return text;
    };
    expect(await offered("house rules")).toContain("The house-rules skill");
    expect(await offered("nano boundaries misc")).toContain("The nano-boundaries skill");
    expect(await offered("nano boundaries misc")).not.toContain("The nano-misc skill");
  });

  it("loads no skill of another agent's workspace", async () => {
    const answer = await load(HARNESS_CHAT, { skill: "writer-only" });
    expect(answer).toContain('No skill matched "writer-only"');
    expect(answer).not.toContain("# writer-only body");
  });
});

describe("skills_load in an Arc chat of the same agent", () => {
  it("says the prompt holds an always-on or pinned skill, and the chat one already loaded", async () => {
    expect(await load(ARC_CHAT, { skill: "house-rules" })).toBe("skipped, base prompt loaded: house-rules");

    expect(await load(ARC_CHAT, { skill: "report-layout" })).toContain("# report-layout body");
    expect(await load(ARC_CHAT, { skill: "report-layout" })).toContain("skipped, already in this chat in full");
  });

  it("says a skill pinned to the chat is in the prompt", async () => {
    await loadSkill("analyst", ARC_CHAT, "report-layout");
    expect(await load(ARC_CHAT, { skill: "report-layout" })).toBe(
      "skipped, pinned to this session and already in your prompt: report-layout",
    );
  });
});
