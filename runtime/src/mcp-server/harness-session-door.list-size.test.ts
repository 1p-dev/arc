import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { recordChosenAgentProfile } from "../agents/agent-profiles/store.js";
import { createSaveMemoryTool } from "../agents/memory/save-memory.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearCoreToolFactoriesForTest, registerCoreToolFactory } from "../plugins/core-registrations.js";
import { workspaceCallerContext } from "../workspaces/access.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "./harness-session/credential.js";
import { connectHarnessSession } from "./harness-session/in-process.test-helpers.js";
import { resetMcpRateLimitsForTests } from "./request-budget.js";

/**
 * What a harness session's MCP costs it up front (lane U, 22 Nov 2026; updated 1 Dec 2026 under D-1201 B3 to include
 * `save_memory`, matching the real 8-tool live harness short list). Before lane U, every agent tool its door serves was
 * listed: 107 tools and about 247,000 characters for one harness agent on a test instance, some 60,000 tokens a
 * session, and more than Copilot CLI on GPT-4.1 has room for. Now its list is `manager_respond`, `journal`,
 * `context_search`, the three that reach the rest, its one messaging tool, and `save_memory`. Measured here with the
 * real agent tools, door and server, the agent's policy opened to everything (the most a harness could be served); the
 * whole list is what the session lists once it has loaded every tool, which is what every session listed before.
 */

const SESSION = "agent:claude:acp:33333333-3333-4333-8333-333333333333";

/** The standalone 7-tool short list ceiling, in characters of the `tools` JSON (13,217 on 1 Dec 2026 under B2 option b). */
const SHORT_LIST_7_MAX_CHARS = 15_000;
/** The live 8-tool short list ceiling (including `save_memory`), in characters of the `tools` JSON (16,274 on 1 Dec 2026). */
const SHORT_LIST_8_MAX_CHARS = 18_000;

const loaded = vi.hoisted(() => new Map<string, string[]>());

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main" }, { id: "claude", tools: { allow: ["*"] } }] } }),
}));

vi.mock("../agents/agent-harness/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/agent-harness/store.js")>();
  return {
    ...actual,
    getAgentHarness: (agentId: string) =>
      agentId === "claude" ? actual.defaultAgentHarnessRow("claude", "claude") : undefined,
  };
});

vi.mock("../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: "",
    store: {},
    canonicalKey: sessionKey,
    entry: sessionKey === SESSION ? { sessionId: "s-size", acp: { agent: "claude" } } : undefined,
  }),
}));

vi.mock("../agents/tools/policy/session-loaded-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/policy/session-loaded-tools.js")>()),
  getLoadedTools: (agentId: string, sessionKey: string) => [...(loaded.get(`${agentId}|${sessionKey}`) ?? [])],
  loadTools: async (agentId: string, sessionKey: string, names: readonly string[]) => {
    const current = loaded.get(`${agentId}|${sessionKey}`) ?? [];
    const added = names.filter((name) => !current.includes(name));
    loaded.set(`${agentId}|${sessionKey}`, [...current, ...added]);
    return { added, alreadyPresent: names.filter((name) => current.includes(name)) };
  },
}));

vi.mock("./harness-session/standing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-session/standing.js")>()),
  readHarnessSessionStanding: vi.fn(() => ({ ok: true, displayName: SESSION })),
}));

let directory = "";

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "mcp-list-size-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  await recordChosenAgentProfile({ agentId: "claude", profile: "harness" });
  resetMcpRateLimitsForTests();
  resetHarnessSessionCredentialsForTests();
  clearCoreToolFactoriesForTest();
  registerCoreToolFactory((ctx) => createSaveMemoryTool(ctx.workspaceDir, workspaceCallerContext(ctx)), "save_memory");
});

afterAll(() => {
  clearCoreToolFactoriesForTest();
  resetHarnessSessionCredentialsForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

async function listJson(
  client: Client,
): Promise<{ names: string[]; chars: number; charsWithoutSaveMemory: number; each: string }> {
  const { tools } = await client.listTools();
  const withoutSaveMemory = tools.filter((tool) => tool.name !== "save_memory");
  return {
    names: tools.map((tool) => tool.name),
    chars: JSON.stringify(tools).length,
    charsWithoutSaveMemory: JSON.stringify(withoutSaveMemory).length,
    each: tools.map((tool) => `${tool.name}=${JSON.stringify(tool).length}`).join(" "),
  };
}

describe("a harness session's list, measured", () => {
  it("lists the live 8-tool short list including save_memory, and the rest is still there to load", async () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, agent: "claude" });
    const client = await connectHarnessSession(SESSION);
    const short = await listJson(client);
    const every = await client.callTool({ name: "tools_search", arguments: {} });
    const names = ((every.structuredContent as { tools: Array<{ name: string }> }).tools ?? []).map(
      (tool) => tool.name,
    );
    for (let at = 0; at < names.length; at += 20) {
      await client.callTool({ name: "tools_load", arguments: { tools: names.slice(at, at + 20) } });
    }
    const whole = await listJson(client);
    await client.close();

    if (process.env.HARNESS_LIST_SIZE_REPORT) {
      process.stdout.write(
        `harness list size: live ${short.names.length} tools ${short.chars} chars (7-tool without save_memory ${short.charsWithoutSaveMemory} chars); whole ${whole.names.length} tools ${whole.chars} chars\nshort: ${short.each}\nwhole: ${whole.each}\n`,
      );
    }
    // The standalone agent tools plus save_memory (the live 8-tool harness kernel, with teammate_send at startup and
    // full teammate loaded on demand).
    expect(names.length).toBeGreaterThan(15);
    expect(short.names).toContain("save_memory");
    expect(short.names).toContain("teammate_send");
    expect(short.names).not.toContain("teammate");
    expect(short.names.length).toBe(8);
    expect(short.charsWithoutSaveMemory).toBeLessThan(SHORT_LIST_7_MAX_CHARS);
    expect(short.chars).toBeLessThan(SHORT_LIST_8_MAX_CHARS);
    expect(whole.names).toEqual(expect.arrayContaining(names));
    expect(whole.names).toContain("teammate");
    expect(whole.chars).toBeGreaterThan(short.chars * 2);
  });
});
