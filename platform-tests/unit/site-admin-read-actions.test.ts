/**
 * Chunk 14 pin: the `site_admin` tool's identity and its READ actions.
 *
 * The write path is covered thoroughly already -- site-admin-write-result.test.ts
 * for persistence and its failure modes, site-admin-config-op.test.ts for the
 * decision layer, site-admin-restart.test.ts for the restart scheduler. What had
 * nothing is the half an agent hits first: the tool's name and advertised action
 * set, and the three read actions that answer without writing.
 *
 * These are an agent-facing contract -- the tool NAME, the action enum, and the
 * error strings a model reads and reacts to -- so they are written down before
 * the module moves. No writer is doubled here on purpose: a read action that
 * writes anything would be a defect, and the fixture would show it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createSiteAdminTool } from "../../runtime/src/agents/tools/site-admin.js";
import { ensureAgentCard } from "../../runtime/src/flowdown/runtime/agent-card.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

let tempDir: string;
let configPath: string;
const savedEnv: Record<string, string | undefined> = {};

function parse(result: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(result.content[0]?.text ?? "{}");
}

async function run(params: Record<string, unknown>): Promise<any> {
  return parse((await createSiteAdminTool().execute("t1", params)) as never);
}

function writeConfig(config: Record<string, unknown>): void {
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "site-admin-read-"));
  configPath = path.join(tempDir, "1p.json");
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  delete process.env.PLAYER_ONE_AGENT_FILES;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true });
  writeConfig({
    agents: {
      defaultAgentId: "main",
      list: [
        { id: "main", name: "Main", model: "claude-opus-4-8", skills: ["a"] },
        { id: "support", name: "Support" },
      ],
    },
    gateway: { port: 18789 },
  });
});

afterEach(() => {
  fs.rmSync(configPath, { force: true });
});

describe("the site_admin tool surface", () => {
  it("is named site_admin and advertises exactly these actions", () => {
    const tool = createSiteAdminTool();
    expect(tool.name).toBe("site_admin");
    // Asserted against the ENUM, not a stringified schema: every one of these
    // names also appears in the action description, so a `toContain` over the
    // rendered schema would pass with the enum emptied. The enum is what a
    // model actually chooses from, so a dropped or renamed verb has to fail.
    // No cast: `parameters` is already the const-asserted schema, so the enum
    // is a readonly tuple of literals and reads straight off it. Casting it to
    // `string[]` was a TS2352 -- the two types do not overlap -- and widening
    // through `unknown` would have thrown away exactly the precision that makes
    // this assertion worth having.
    const actionEnum = tool.parameters.properties.action.enum;
    expect([...actionEnum]).toEqual([
      "list_agents",
      "get_agent",
      "update_agent",
      "get_config",
      "update_config",
      "batch",
      "restart",
      "clear_update",
      "begin_update",
    ]);
  });

  it("says per-agent tool policy is not writable here", () => {
    // The description is the only place an agent is told the boundary, so the
    // sentence is part of the contract, not decoration.
    expect(createSiteAdminTool().description).toContain(
      "Per-agent tool policy is operator-managed",
    );
  });
});

describe("the site_admin result envelope", () => {
  it("signals failure by an `error` key, not a status field or an isError flag", async () => {
    // There is no `status`. A caller distinguishing success from failure has to
    // look for `error`, and every assertion in this file rests on that.
    const good = await run({ action: "get_config", section: "gateway" });
    const bad = await run({ action: "get_config" });
    expect(good).not.toHaveProperty("error");
    expect(good).not.toHaveProperty("status");
    expect(bad).toHaveProperty("error");
    expect(bad).not.toHaveProperty("status");
  });

  it("puts one JSON text part in the content array", async () => {
    const raw = (await createSiteAdminTool().execute("t1", {
      action: "get_config",
      section: "gateway",
    })) as { content: Array<{ type: string; text: string }> };
    expect(raw.content).toHaveLength(1);
    expect(raw.content[0]!.type).toBe("text");
    expect(() => JSON.parse(raw.content[0]!.text)).not.toThrow();
  });
});

describe("site_admin list_agents", () => {
  it("projects each agent onto a fixed summary shape", async () => {
    const result = await run({ action: "list_agents" });
    expect(result).not.toHaveProperty("error");
    expect(result.agents.map((a: any) => a.id)).toEqual(["main", "support"]);

    // A FIXED projection -- eight keys, always present, defaulted rather than
    // omitted. Not "the stored record minus some fields": a key added to an
    // agent entry does not appear here until this function is changed.
    expect(Object.keys(result.agents[0]).sort()).toEqual([
      "avatar",
      "domain",
      "emoji",
      "id",
      "model",
      "name",
      "skills",
      "workspace",
    ]);
    expect(result.agents[0]).toEqual({
      id: "main",
      // No contact card in this fixture: main's default name, not the
      // registration's old copy.
      name: "Ready",
      emoji: "",
      avatar: "",
      domain: "",
      skills: ["a"],
      workspace: "",
      // Flattened from `model.primary`; the fixture's plain string is not one,
      // so it reads null rather than echoing the raw value.
      model: null,
    });
    // Absent optional fields become empty defaults, never undefined.
    expect(result.agents[1]).toMatchObject({ id: "support", skills: [], workspace: "" });
  });

  it("takes the display name and emoji from the agent's contact card, never the old identity fields", async () => {
    setOrchestrationDbPathForTests(":memory:");
    try {
      ensureAgentCard({ agentId: "a1", name: "From card", emoji: "🦊" });
      writeConfig({
        agents: {
          list: [
            { id: "a1", name: "Stale", identity: { name: "From identity", emoji: "*", avatar: "avatar.webp" } },
            { id: "a2", identity: { name: "From identity", emoji: "*" } },
          ],
        },
      });
      const result = await run({ action: "list_agents" });
      expect(result.agents[0]).toMatchObject({ name: "From card", emoji: "🦊", avatar: "" });
      expect(result.agents[1]).toMatchObject({ emoji: "" });
      // ...and falls back to the id when the agent has no card.
      expect(result.agents[1]).toMatchObject({ name: "a2" });
    } finally {
      closeOrchestrationDb();
      setOrchestrationDbPathForTests(null);
    }
  });

  it("reports model.primary when the entry carries the structured form", async () => {
    writeConfig({ agents: { list: [{ id: "a1", model: { primary: "gpt-5.4" } }] } });
    const result = await run({ action: "list_agents" });
    expect(result.agents[0]!.model).toBe("gpt-5.4");
  });

  it("answers a configured-but-empty roster with a message, not an error", async () => {
    writeConfig({ agents: { list: [] } });
    expect(await run({ action: "list_agents" })).toEqual({
      agents: [],
      message: "No agents configured.",
    });
  });

  it("answers the same way when the list key is absent entirely", async () => {
    writeConfig({ gateway: { port: 1 } });
    expect(await run({ action: "list_agents" })).toEqual({
      agents: [],
      message: "No agents configured.",
    });
  });
});

describe("site_admin get_agent", () => {
  it("returns the whole stored agent, which list_agents deliberately does not", async () => {
    const result = await run({ action: "get_agent", agentId: "main" });
    expect(result).not.toHaveProperty("error");
    expect(result.agent).toMatchObject({ id: "main", name: "Main", skills: ["a"] });
  });

  it("refuses a missing agentId with its stable string", async () => {
    expect(await run({ action: "get_agent" })).toMatchObject({
      error: "missing_param",
      message: "agentId is required for get_agent",
    });
  });

  it("names the agent it could not find", async () => {
    expect(await run({ action: "get_agent", agentId: "ghost" })).toMatchObject({
      error: "agent_not_found",
      message: "No agent with id 'ghost'",
    });
  });
});

describe("site_admin get_config", () => {
  it("returns the named section", async () => {
    expect(await run({ action: "get_config", section: "gateway" })).toMatchObject({
      section: "gateway",
      value: { port: 18789 },
    });
  });

  it("reports an absent section as ok with exists:false, not as an error", async () => {
    // The difference matters: an agent probing for an optional section must not
    // be told the call failed.
    expect(await run({ action: "get_config", section: "voice" })).toMatchObject({
      section: "voice",
      exists: false,
      message: "No 'voice' key in config.",
    });
  });

  it("refuses a missing section with its stable string", async () => {
    expect(await run({ action: "get_config" })).toMatchObject({
      error: "missing_param",
      message: "section is required for get_config",
    });
  });
});

describe("site_admin when the config cannot be read", () => {
  it("refuses every action with config_not_found, naming the path", async () => {
    fs.rmSync(configPath, { force: true });
    const result = await run({ action: "list_agents" });
    expect(result).toMatchObject({ error: "config_not_found" });
    expect(result.message).toContain(configPath);
  });
});

describe("read actions do not write", () => {
  it("leaves the config file byte-identical", async () => {
    const before = fs.readFileSync(configPath, "utf-8");
    await run({ action: "list_agents" });
    await run({ action: "get_agent", agentId: "main" });
    await run({ action: "get_config", section: "gateway" });
    expect(fs.readFileSync(configPath, "utf-8")).toBe(before);

    // Control: the fixture IS writable and this assertion can fail, so the
    // three no-writes above are the tool's behaviour and not a read-only file.
    fs.writeFileSync(configPath, `${before}\n`);
    expect(fs.readFileSync(configPath, "utf-8")).not.toBe(before);
  });
});
