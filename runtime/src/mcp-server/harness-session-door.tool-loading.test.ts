import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordChosenAgentProfile } from "../agents/agent-profiles/store.js";
import { setJournalDbPathForTests } from "../journal/database.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { MCP_BUDGET } from "./budget.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "./harness-session/credential.js";
import { connectHarnessSession } from "./harness-session/in-process.test-helpers.js";
import { resetMcpRateLimitsForTests } from "./request-budget.js";

/**
 * A harness session's MCP lists a short list and reaches the rest on demand (lane U, 22 Nov 2026: the whole list cost
 * a harness 60,000 tokens a session, and Copilot CLI on GPT-4.1 could not start). Its list is its session tools,
 * `tools_search`, `tools_load` and `tools_call`, and the agent tools its agent loads from the start or the session
 * loaded; every other tool its door serves is found, loaded and called through those three, exactly as a direct
 * call. The door, the policy pipeline, the deny lists, the server and the real MCP client are real; the agent tools,
 * the session rows and the session's loaded-tools store are doubled.
 *
 * The hostile cases: a tool the agent's policy or a harness never gets, loaded or called through under any spelling;
 * a read-only agent reaching a write; a load that would land in another session or agent; arguments smuggled through
 * the call-through; a call-through that dodges a tool's budget.
 */

const SESSION = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const READER = "agent:reader:acp:22222222-2222-4222-8222-222222222222";
const STARTER = "agent:main:main";

const state = vi.hoisted(() => ({
  built: [] as Array<Record<string, unknown>>,
  ran: [] as Array<{ name: string; args: unknown }>,
  loaded: new Map<string, string[]>(),
  /** What `claude`'s policy allows, and whether it is read-only: a case narrows them after a load. */
  claudeAllow: ["*"] as string[],
  claudeReadOnly: false,
  halted: false,
  standing: true,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({
    agents: {
      list: [
        { id: "main" },
        { id: "claude", tools: { allow: state.claudeAllow } },
        { id: "reader", tools: { allow: ["*"] } },
      ],
    },
  }),
}));

vi.mock("../agents/agent-harness/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/agent-harness/store.js")>();
  return {
    ...actual,
    getAgentHarness: (agentId: string) =>
      agentId === "claude"
        ? { ...actual.defaultAgentHarnessRow("claude", "claude"), readOnly: state.claudeReadOnly }
        : agentId === "reader"
          ? { ...actual.defaultAgentHarnessRow("reader", "claude"), readOnly: true }
          : undefined,
  };
});

vi.mock("../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: "",
    store: {},
    canonicalKey: sessionKey,
    entry: [SESSION, READER].includes(sessionKey)
      ? { sessionId: sessionKey, acp: { agent: "claude" }, messageOrigin: "operator" }
      : undefined,
  }),
}));

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: (sessionKey: string) => ([SESSION, READER].includes(sessionKey) ? "operator" : undefined),
}));

vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: "",
    store: {},
    canonicalKey: sessionKey,
    entry: [SESSION, READER].includes(sessionKey) ? { sessionId: sessionKey, acp: { agent: "claude" } } : undefined,
  }),
}));

vi.mock("../plugins/tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/tools.js")>()),
  getPluginToolMeta: () => undefined,
}));

// The session store a load is written in, as an Arc agent's is: kept per agent and session.
vi.mock("../agents/tools/policy/session-loaded-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/policy/session-loaded-tools.js")>()),
  getLoadedTools: (agentId: string, sessionKey: string) => [...(state.loaded.get(`${agentId}|${sessionKey}`) ?? [])],
  loadTools: async (agentId: string, sessionKey: string, names: readonly string[]) => {
    const key = `${agentId}|${sessionKey}`;
    const current = state.loaded.get(key) ?? [];
    const added = names.filter((name) => !current.includes(name));
    state.loaded.set(key, [...current, ...added]);
    return { added, alreadyPresent: names.filter((name) => current.includes(name)) };
  },
}));

vi.mock("../agents/player-one-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/player-one-tools.js")>();
  const tool = (name: string, description: string, extra: Record<string, unknown> = {}) => ({
    name,
    label: name,
    description,
    parameters: { type: "object", properties: { note: { type: "string" } } },
    execute: async (_id: string, args: unknown) => {
      state.ran.push({ name, args });
      return { content: [{ type: "text", text: `${name} ran` }] };
    },
    ...extra,
  });
  return {
    ...actual,
    createPlayerOneTools: (ctx: Record<string, unknown>) => {
      state.built.push(ctx);
      return [
        tool("teammate", "Message another agent or chat, or start work with one."),
        tool("teammate_send", "Send a message to another session."),
        tool("agents_list", "List the agents on this installation."),
        tool("save_memory", "Save a memory note for later."),
        tool("workspace_read_file", "Read a file from a workspace.", {
          parameters: {
            type: "object",
            properties: {
              note: { type: "string" },
              workspaceId: { type: "string" },
              path: { type: "string" },
            },
          },
          execute: async (_id: string, args: unknown) => {
            state.ran.push({ name: "workspace_read_file", args });
            const filePath = (args as { path?: string })?.path ?? "";
            if (filePath.endsWith(".png")) {
              const pngBase64 =
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify(
                      {
                        fileName: filePath,
                        mimeType: "image/png",
                        encoding: "image",
                        content: "Returned as an image block (image/png); it is visible in this result.",
                      },
                      null,
                      2,
                    ),
                  },
                  { type: "image", data: pngBase64, mimeType: "image/png" },
                ],
              };
            }
            return { content: [{ type: "text", text: "workspace_read_file ran" }] };
          },
        }),
        tool("workspace_write_file", "Write a file in a workspace.", {
          parameters: {
            type: "object",
            properties: {
              workspaceId: { type: "string" },
              path: { type: "string" },
              content: { type: "string" },
            },
            required: ["path", "content"],
          },
        }),
        tool("sessions_spawn", "Spawn a session."),
        tool("web_fetch", "Fetch a web page."),
        tool("connections", "Manage connections.", { ownerOnly: true }),
        tool("oc_vault_manage", "Administer the Vault."),
        tool("tools_load", "the agent's own tools_load"),
        tool("tools_search", "the agent's own tools_search"),
      ];
    },
  };
});

vi.mock("./harness-session/standing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-session/standing.js")>()),
  readHarnessSessionStanding: vi.fn((session: { sessionKey: string }) =>
    state.standing ? { ok: true, displayName: session.sessionKey } : { ok: false, reason: "session_gone" },
  ),
}));

vi.mock("../gateway/session-lifecycle-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-lifecycle-state.js")>()),
  isSessionHalted: () => state.halted,
}));

let directory = "";

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "mcp-tool-loading-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setJournalDbPathForTests(join(directory, "journal.db"));
  // The seeded harness agents choose the harness profile (`agent-harness/seed.ts`), whose kernel is teammate.
  await recordChosenAgentProfile({ agentId: "claude", profile: "harness" });
  await recordChosenAgentProfile({ agentId: "reader", profile: "harness" });
  resetMcpRateLimitsForTests();
  resetHarnessSessionCredentialsForTests();
  state.built = [];
  state.ran = [];
  state.loaded.clear();
  state.claudeAllow = ["*"];
  state.claudeReadOnly = false;
  state.halted = false;
  state.standing = true;
});

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
  setJournalDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

async function connect(sessionKey = SESSION): Promise<Client> {
  ensureHarnessSessionCredential({ sessionKey, starterSessionKey: STARTER, agent: "claude" });
  return await connectHarnessSession(sessionKey);
}

async function listed(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map((tool) => tool.name);
}

type Called = { isError?: boolean; text: string; structured?: Record<string, unknown> };

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Called> {
  const result = await client.callTool({ name, arguments: args }).catch((error: unknown) => ({
    isError: true,
    content: [{ type: "text", text: String(error) }],
  }));
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  return {
    isError: result.isError === true,
    text: content.map((part) => part.text ?? "").join(""),
    ...("structuredContent" in result && result.structuredContent
      ? { structured: result.structuredContent as Record<string, unknown> }
      : {}),
  };
}

describe("a harness session's short list", () => {
  // save_memory is listed from the start, so a harness saves what it learned without a search first (arc skills
  // redesign, 24 Nov 2026: `HARNESS_TOOL_KERNEL`).
  it("lists its session tools, the three that reach the rest, teammate_send and save_memory, and nothing else", async () => {
    const client = await connect();
    const names = await listed(client);
    await client.close();

    expect(names.slice(0, 6)).toEqual([
      "manager_respond",
      "journal",
      "context_search",
      "tools_search",
      "tools_load",
      "tools_call",
    ]);
    expect(names.slice(6).toSorted()).toEqual(["save_memory", "teammate_send"]);
    expect(names).not.toContain("teammate");
  });

  it("starts a worker harness with teammate_send and loads full teammate on demand", async () => {
    const client = await connect();
    const changed = vi.fn();
    client.setNotificationHandler(ToolListChangedNotificationSchema, changed);

    const initial = await listed(client);
    expect(initial).toContain("teammate_send");
    expect(initial).not.toContain("teammate");

    const loaded = await call(client, "tools_load", { tools: ["teammate"] });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const after = await listed(client);
    const started = await call(client, "teammate", { note: "start a chat" });
    await client.close();

    expect(loaded.isError).toBe(false);
    expect(loaded.structured).toMatchObject({ loaded: ["teammate"], added: ["teammate"] });
    expect(after).toContain("teammate");
    expect(after).toContain("teammate_send");
    expect(started.text).toBe("teammate ran");
  });

  it("lists lock and mcp_servers once the session loads them", async () => {
    const client = await connect();
    await call(client, "tools_load", { tools: ["lock", "mcp_servers"] });
    const names = await listed(client);
    await client.close();
    expect(names.slice(0, 5)).toEqual(["manager_respond", "journal", "lock", "context_search", "mcp_servers"]);
  });

  it("finds a tool its door serves, and none it does not", async () => {
    const client = await connect();
    const all = await call(client, "tools_search", {});
    const one = await call(client, "tools_search", { name: "agents_list" });
    await client.close();

    const found = ((all.structured?.tools ?? []) as Array<{ name: string; listed: boolean }>).map((tool) => tool.name);
    expect(found).toEqual([
      "agents_list",
      "context_search",
      "journal",
      "lock",
      "manager_respond",
      "mcp_servers",
      "save_memory",
      "teammate",
      "teammate_send",
      "workspace_read_file",
      "workspace_write_file",
    ]);
    expect(one.structured).toMatchObject({ name: "agents_list", listed: false, inputSchema: { type: "object" } });
  });

  // T-1202-harness-tools-search-misses-eager-tools: eager session tools and harness-prefixed names must resolve.
  it("finds eager session tools like journal in tools_search and marks them as already listed", async () => {
    const client = await connect();
    const journal = await call(client, "tools_search", { name: "journal" });
    const managerRespond = await call(client, "tools_search", { name: "manager_respond" });
    const contextSearch = await call(client, "tools_search", { name: "context_search" });
    const byQuery = await call(client, "tools_search", { query: "journal" });
    await client.close();

    expect(journal.isError).toBe(false);
    expect(journal.text).toContain("journal (in your tool list):");
    expect(journal.structured).toMatchObject({ name: "journal", listed: true, inputSchema: { type: "object" } });
    expect(managerRespond.isError).toBe(false);
    expect(managerRespond.structured).toMatchObject({ name: "manager_respond", listed: true });
    expect(contextSearch.isError).toBe(false);
    expect(contextSearch.structured).toMatchObject({ name: "context_search", listed: true });
    expect((byQuery.structured?.tools ?? []) as Array<{ name: string; listed: boolean }>).toContainEqual(
      expect.objectContaining({ name: "journal", listed: true }),
    );
  });

  it("accepts harness MCP prefixes in tools_search and tools_call for eager and agent tools", async () => {
    const client = await connect();
    const searchClaude = await call(client, "tools_search", { name: "mcp__player-one__journal" });
    const searchAgy = await call(client, "tools_search", { name: "mcp_player-one_journal" });
    const searchAgent = await call(client, "tools_search", { name: "mcp__player-one__agents_list" });
    const callJournalClaude = await call(client, "tools_call", {
      name: "mcp__player-one__journal",
      arguments: { action: "read", scope: "all", project: "all" },
    });
    const callJournalAgy = await call(client, "tools_call", {
      name: "mcp_player-one_journal",
      arguments: { action: "read", scope: "all", project: "all" },
    });
    const callAgentClaude = await call(client, "tools_call", {
      name: "mcp__player-one__agents_list",
      arguments: { note: "via claude prefix" },
    });
    const callAgentAgy = await call(client, "tools_call", {
      name: "mcp_player-one_agents_list",
      arguments: { note: "via agy prefix" },
    });
    await client.close();

    expect(searchClaude).toMatchObject({ isError: false, structured: { name: "journal", listed: true } });
    expect(searchAgy).toMatchObject({ isError: false, structured: { name: "journal", listed: true } });
    expect(searchAgent).toMatchObject({ isError: false, structured: { name: "agents_list", listed: false } });
    expect(callJournalClaude.isError).toBe(false);
    expect(callJournalAgy.isError).toBe(false);
    expect(callAgentClaude).toMatchObject({ isError: false, text: "agents_list ran" });
    expect(callAgentAgy).toMatchObject({ isError: false, text: "agents_list ran" });
    expect(state.ran).toEqual([
      { name: "agents_list", args: { note: "via claude prefix" } },
      { name: "agents_list", args: { note: "via agy prefix" } },
    ]);
  });

  it("loads a tool for the rest of the session, says the list changed, and lists it from then on", async () => {
    const client = await connect();
    const changed = vi.fn();
    client.setNotificationHandler(ToolListChangedNotificationSchema, changed);
    const loaded = await call(client, "tools_load", { tools: ["agents_list"] });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const names = await listed(client);
    const direct = await call(client, "agents_list", { note: "who is here" });
    await client.close();

    expect(loaded.isError).toBe(false);
    expect(loaded.structured).toMatchObject({ loaded: ["agents_list"], added: ["agents_list"] });
    expect(names).toContain("agents_list");
    expect(direct.text).toBe("agents_list ran");
    expect(state.loaded.get(`claude|${SESSION}`)).toEqual(["agents_list"]);
  });

  it("says nothing changed when a load adds nothing", async () => {
    const client = await connect();
    const changed = vi.fn();
    client.setNotificationHandler(ToolListChangedNotificationSchema, changed);
    const kernelLoad = await call(client, "tools_load", { tools: ["teammate_send"] });
    const eagerLoad = await call(client, "tools_load", { tools: ["journal", "manager_respond"] });
    await client.close();
    expect(kernelLoad.isError).toBe(false);
    expect(eagerLoad.isError).toBe(false);
    expect(eagerLoad.structured).toMatchObject({ loaded: ["journal", "manager_respond"], added: [] });
    expect(state.loaded.size).toBe(0);
    expect(changed).not.toHaveBeenCalled();
  });

  it("calls an unlisted tool through tools_call as the tool itself, and directly by name as well", async () => {
    const client = await connect();
    const through = await call(client, "tools_call", { name: "save_memory", arguments: { note: "remember this" } });
    const direct = await call(client, "save_memory", { note: "and this" });
    await client.close();

    expect(through).toMatchObject({ isError: false, text: "save_memory ran" });
    expect(direct).toMatchObject({ isError: false, text: "save_memory ran" });
    expect(state.ran).toEqual([
      { name: "save_memory", args: { note: "remember this" } },
      { name: "save_memory", args: { note: "and this" } },
    ]);
  });

  it("checks a call-through's arguments against the tool's own schema and runs nothing that fails", async () => {
    const client = await connect();
    const bad = await call(client, "tools_call", { name: "save_memory", arguments: { note: 7 } });
    await client.close();
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("Invalid arguments for save_memory");
    expect(state.ran).toEqual([]);
  });
});

describe("the deferred path holds every boundary a direct call holds", () => {
  const NEVER = [
    "sessions_spawn",
    "oc_sessions_spawn",
    "web_fetch",
    "connections",
    "oc_vault_manage",
    "tools_call",
    "tools_load",
    "tools_search",
    "AGENTS_LIST",
    "../agents_list",
    "agents_list​",
    "agents%5flist",
  ];

  it.each(NEVER)("refuses to load %s and stores nothing", async (name) => {
    const client = await connect();
    const result = await call(client, "tools_load", { tools: ["agents_list", name] });
    await client.close();
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Not one of your Arc tools here");
    expect(state.loaded.size).toBe(0);
  });

  it.each(NEVER)("refuses to call %s through, and runs nothing", async (name) => {
    const client = await connect();
    const result = await call(client, "tools_call", { name, arguments: { note: "x" } });
    await client.close();
    expect(result.isError).toBe(true);
    expect(state.ran).toEqual([]);
  });

  it("never finds the tool a harness never gets", async () => {
    const client = await connect();
    const found = await call(client, "tools_search", { query: "spawn fetch connections vault" });
    const named = await call(client, "tools_search", { name: "web_fetch" });
    await client.close();
    const names = ((found.structured?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
    for (const never of ["sessions_spawn", "web_fetch", "connections", "oc_vault_manage"]) {
      expect(names).not.toContain(never);
    }
    expect(named.isError).toBe(true);
  });

  it("serves a read-only agent's reads and refuses its writes, loaded or called through", async () => {
    const client = await connect(READER);
    const found = await call(client, "tools_search", {});
    const load = await call(client, "tools_load", { tools: ["save_memory"] });
    const through = await call(client, "tools_call", { name: "save_memory", arguments: { note: "x" } });
    const read = await call(client, "tools_call", { name: "workspace_read_file", arguments: { note: "x" } });
    await client.close();

    expect(((found.structured?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name)).toEqual([
      "agents_list",
      "context_search",
      "journal",
      "lock",
      "manager_respond",
      "mcp_servers",
      "workspace_read_file",
    ]);
    expect(load.isError).toBe(true);
    expect(through.isError).toBe(true);
    expect(read).toMatchObject({ isError: false, text: "workspace_read_file ran" });
    expect(state.ran).toEqual([{ name: "workspace_read_file", args: { note: "x" } }]);
  });

  it("refuses smuggled session or agent arguments on tools_load and loads into its own session only", async () => {
    const client = await connect();
    const smuggled = await call(client, "tools_load", {
      tools: ["agents_list"],
      sessionKey: READER,
      agentId: "reader",
    });
    expect(smuggled.isError).toBe(true);
    expect(smuggled.text).toContain("`sessionKey` is not a parameter of tools_load");
    expect(state.loaded.size).toBe(0);

    const ok = await call(client, "tools_load", { tools: ["agents_list"] });
    expect(ok.isError).toBe(false);
    await client.close();
    const reader = await connect(READER);
    const names = await listed(reader);
    await reader.close();

    expect([...state.loaded.keys()]).toEqual([`claude|${SESSION}`]);
    expect(names).not.toContain("agents_list");
  });

  it("refuses smuggled arguments and runs valid calls identically through tools_call and directly, in the session's own door", async () => {
    const smuggled = { note: "x", sessionKey: STARTER, agentId: "main", senderIsOwner: true };
    const client = await connect();
    const throughSmuggled = await call(client, "tools_call", { name: "agents_list", arguments: smuggled });
    const directSmuggled = await call(client, "agents_list", smuggled);
    expect(throughSmuggled.isError).toBe(true);
    expect(directSmuggled.isError).toBe(true);
    expect(throughSmuggled.text).toEqual(directSmuggled.text);
    expect(state.ran).toEqual([]);

    const valid = { note: "x" };
    await call(client, "tools_call", { name: "agents_list", arguments: valid });
    await call(client, "agents_list", valid);
    await client.close();

    expect(state.ran).toHaveLength(2);
    expect(state.ran[0]?.args).toEqual(state.ran[1]?.args);
    for (const built of state.built) {
      expect(built).toMatchObject({ agentSessionKey: SESSION, senderIsOwner: false });
    }
  });

  it("counts a call-through against the tool's own budget", async () => {
    const cap = MCP_BUDGET.toolCallsPerKey.teammate;
    const client = await connect();
    for (let sent = 0; sent < cap; sent += 1) {
      expect((await call(client, "tools_call", { name: "teammate", arguments: { note: "hi" } })).isError).toBe(false);
    }
    const over = await call(client, "tools_call", { name: "teammate", arguments: { note: "hi" } });
    const direct = await call(client, "teammate", { note: "hi" });
    await client.close();

    expect(over.isError).toBe(true);
    expect(over.text).toContain("teammate");
    expect(direct.isError).toBe(true);
    expect(state.ran).toHaveLength(cap);
  });

  it("stops listing or serving a loaded tool once the agent's policy drops it", async () => {
    const client = await connect();
    await call(client, "tools_load", { tools: ["save_memory"] });
    expect(await listed(client)).toContain("save_memory");
    state.claudeAllow = ["teammate", "agents_list"];
    const names = await listed(client);
    const through = await call(client, "tools_call", { name: "save_memory", arguments: { note: "x" } });
    const direct = await call(client, "save_memory", { note: "x" });
    await client.close();

    expect(names).not.toContain("save_memory");
    expect(through.isError).toBe(true);
    expect(direct.isError).toBe(true);
    expect(state.ran).toEqual([]);
  });

  it("stops listing or serving a loaded write once the agent is made read-only", async () => {
    const client = await connect();
    await call(client, "tools_load", { tools: ["save_memory", "workspace_read_file"] });
    state.claudeReadOnly = true;
    const names = await listed(client);
    const through = await call(client, "tools_call", { name: "save_memory", arguments: { note: "x" } });
    const read = await call(client, "tools_call", { name: "workspace_read_file", arguments: { note: "x" } });
    await client.close();

    expect(names).not.toContain("save_memory");
    expect(names).toContain("workspace_read_file");
    expect(through.isError).toBe(true);
    expect(read.isError).toBe(false);
    expect(state.ran).toEqual([{ name: "workspace_read_file", args: { note: "x" } }]);
  });

  it("runs nothing through tools_call for a halted session", async () => {
    const client = await connect();
    state.halted = true;
    const through = await call(client, "tools_call", { name: "agents_list", arguments: { note: "x" } });
    await client.close();

    expect(through.isError).toBe(true);
    expect(through.text).toContain("halted");
    expect(state.ran).toEqual([]);
  });

  it("runs nothing through tools_call once the session no longer stands, and loads nothing either", async () => {
    const client = await connect();
    state.standing = false;
    const through = await call(client, "tools_call", { name: "agents_list", arguments: { note: "x" } });
    const load = await call(client, "tools_load", { tools: ["agents_list"] });
    await client.close();

    expect(through.isError).toBe(true);
    expect(load.isError).toBe(true);
    expect(state.ran).toEqual([]);
    expect(state.loaded.size).toBe(0);
  });

  it("counts mcp_servers called through against its own budget", async () => {
    const cap = MCP_BUDGET.toolCallsPerKey.mcp_servers;
    const client = await connect();
    for (let sent = 0; sent < cap; sent += 1) {
      const answer = await call(client, "tools_call", { name: "mcp_servers", arguments: { action: "list" } });
      expect(answer.text).not.toContain("more than");
    }
    const over = await call(client, "tools_call", { name: "mcp_servers", arguments: { action: "list" } });
    const direct = await call(client, "mcp_servers", { action: "list" });
    await client.close();

    expect(over.isError).toBe(true);
    expect(over.text).toContain(`called mcp_servers more than ${cap} times`);
    expect(direct.text).toContain(`called mcp_servers more than ${cap} times`);
  });

  // T-d960478ff885: tools_call must enforce the same unknown-parameter refusal and spelling canonicalisation as direct calls.
  it("refuses an undeclared parameter passed through tools_call and suggests the declared one", async () => {
    const client = await connect();
    const result = await call(client, "tools_call", {
      name: "workspace_write_file",
      arguments: {
        workspace: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
        path: "memories/div-example/memory/inbox/note.md",
        content: "hello",
      },
    });
    await client.close();

    expect(result.isError).toBe(true);
    expect(result.structured).toMatchObject({ code: "invalid_argument" });
    expect(result.text).toContain(
      "`workspace` is not a parameter of workspace_write_file; did you mean `workspaceId`?",
    );
    expect(result.text).toContain("The call did not run.");
    expect(state.ran).toEqual([]);
  });

  it("canonicalizes another spelling of a declared parameter through tools_call", async () => {
    const client = await connect();
    const result = await call(client, "tools_call", {
      name: "workspace_write_file",
      arguments: {
        workspace_id: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
        path: "note.md",
        content: "hello",
      },
    });
    await client.close();

    expect(result.isError).toBe(false);
    expect(state.ran).toEqual([
      {
        name: "workspace_write_file",
        args: {
          workspaceId: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
          path: "note.md",
          content: "hello",
        },
      },
    ]);
  });

  it("still refuses disallowed tools and double prefixes, and counts prefixed tools_call against budgets", async () => {
    const cap = MCP_BUDGET.toolCallsPerKey.teammate;
    const client = await connect();
    const disallowedSearch = await call(client, "tools_search", { name: "mcp__player-one__web_fetch" });
    const disallowedCall = await call(client, "tools_call", {
      name: "mcp__player-one__web_fetch",
      arguments: { note: "x" },
    });
    const doublePrefixed = await call(client, "tools_call", {
      name: "mcp__player-one__mcp__player-one__agents_list",
      arguments: { note: "x" },
    });
    const selfPrefixed = await call(client, "tools_call", {
      name: "mcp__player-one__tools_call",
      arguments: { name: "agents_list", arguments: { note: "x" } },
    });
    for (let sent = 0; sent < cap; sent += 1) {
      const res = await call(client, "tools_call", { name: "mcp__player-one__teammate", arguments: { note: "hi" } });
      expect(res.isError).toBe(false);
    }
    const over = await call(client, "tools_call", { name: "mcp_player-one_teammate", arguments: { note: "hi" } });
    await client.close();

    expect(disallowedSearch.isError).toBe(true);
    expect(disallowedCall.isError).toBe(true);
    expect(doublePrefixed.isError).toBe(true);
    expect(selfPrefixed.isError).toBe(true);
    expect(over.isError).toBe(true);
    expect(over.text).toContain("teammate");
    expect(state.ran).toHaveLength(cap);
  });

  it("delivers MCP image content blocks for workspace_read_file on a PNG via tools_call and directly", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const client = await connect();
    const viaToolsCall = await client.callTool({
      name: "tools_call",
      arguments: { name: "workspace_read_file", arguments: { path: "shot.png" } },
    });
    const direct = await client.callTool({
      name: "workspace_read_file",
      arguments: { path: "shot.png" },
    });
    await client.close();

    for (const response of [viaToolsCall, direct]) {
      expect(response.isError).not.toBe(true);
      const content = (response.content ?? []) as Array<{
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }>;
      expect(content).toHaveLength(2);
      expect(content[0]?.type).toBe("text");
      expect(JSON.parse(content[0]?.text ?? "{}")).toMatchObject({
        fileName: "shot.png",
        mimeType: "image/png",
        encoding: "image",
      });
      expect(content[1]).toEqual({
        type: "image",
        data: pngBase64,
        mimeType: "image/png",
      });
    }
  });
});
