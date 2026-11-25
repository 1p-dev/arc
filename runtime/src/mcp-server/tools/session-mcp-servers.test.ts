/**
 * `mcp_servers` on a harness session's MCP (harness agents plan, decision
 * 13): a harness agent adds an MCP server for itself. Over a real 1p.db with
 * a real harness row; the card itself is doubled (`askForAccess` has its own
 * tests and guards), so each case says what the tool asks it and what it
 * writes. The hostile cases: another agent named in the arguments, a key
 * slipped past the card, a refused server, a turn from outside, and a session
 * that no longer stands.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import { listAgentOwnMcpServers, putAgentOwnMcpServer } from "../../agents/harness-mcp-own-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { McpSessionActor } from "../session-actor.js";
import { McpToolError } from "../tool-definition.js";
import { SESSION_MCP_SERVERS_TOOL } from "./session-mcp-servers.js";

const askForAccess = vi.hoisted(() => vi.fn());
vi.mock("../../agents/tools/permission-request-tool.js", () => ({ askForAccess }));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ mcp: { servers: { github: { command: "npx", args: ["gh-mcp"] } } } }),
}));

const SESSION = "agent:robin:acp:11111111-1111-4111-8111-111111111111";
const ITEM = "11111111-2222-4333-8444-555555555555";
const REF = `vault:{${ITEM}}`;
const LOCAL = { command: "npx", args: ["-y", "@acme/docs-mcp"] };
const KEYED = { url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${REF}` } };

let directory = "";

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "mcp-own-servers-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  // Computer reach and writable: the one kind of agent whose keyless local server needs no card (H2's ruling).
  await setAgentHarness({ ...defaultAgentHarnessRow("robin", "codex"), reach: "computer" });
  askForAccess.mockReset();
  askForAccess.mockResolvedValue({
    ok: true,
    message: "Asked the operator.",
    requestId: "req-1",
    question: "q",
    alreadyAsked: false,
  });
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function actor(overrides: Partial<McpSessionActor> = {}): McpSessionActor {
  return {
    logId: "credential=hs_test",
    sessionKey: SESSION,
    starterSessionKey: "agent:main:main",
    agentId: "robin",
    speakerKey: "hs_test",
    requireStanding: () => "Robin",
    turn: () => ({ runId: "run-1", origin: { origin: "operator", passedOn: false } }),
    ...overrides,
  };
}

/** The tool as the MCP server calls it: arguments through its own schema first. */
async function call(args: Record<string, unknown>, as: McpSessionActor = actor()) {
  const parsed = z.object(SESSION_MCP_SERVERS_TOOL.inputSchema).safeParse(args);
  if (!parsed.success) {
    throw new McpToolError("invalid_argument", parsed.error.message);
  }
  return await SESSION_MCP_SERVERS_TOOL.run({ actor: as }, parsed.data);
}

describe("mcp_servers adds a server for the agent itself", () => {
  it("adds one that holds no key at once, to its own list and to nobody else's", async () => {
    const result = await call({ action: "add", name: "docs", server: LOCAL });

    expect(result.structured).toEqual({ status: "added", name: "docs", kind: "local" });
    expect(listAgentOwnMcpServers("robin")).toEqual([
      { agentId: "robin", name: "docs", entry: LOCAL, approval: "none" },
    ]);
    expect(askForAccess).not.toHaveBeenCalled();
  });

  it("puts one that holds a key to the operator for the agent itself, and writes nothing until their yes", async () => {
    const result = await call({ action: "add", name: "linear", server: KEYED, reason: "It files the issues." });

    expect(result.structured).toEqual({ status: "pending_operator_approval", name: "linear", requestId: "req-1" });
    expect(askForAccess).toHaveBeenCalledWith({
      requesterId: "robin",
      change: { kind: "mcp-server", name: "linear", serverKind: "remote", server: KEYED },
      reason: "It files the issues.",
      sessionKey: SESSION,
      // A harness asking for its own access: the inside rule lets that through its session (#208 second look, item 18).
      operatorDeviceTurn: {
        sessionKey: SESSION,
        runId: "run-1",
        origin: { origin: "operator", passedOn: false },
        harnessOwnAsk: true,
      },
    });
    expect(askForAccess.mock.calls[0]?.[0]).not.toHaveProperty("targetId");
    expect(listAgentOwnMcpServers("robin")).toEqual([]);
  });

  it("asks for a reason before it puts a key to the operator", async () => {
    await expect(call({ action: "add", name: "linear", server: KEYED })).rejects.toThrow(/give a reason/u);
    expect(askForAccess).not.toHaveBeenCalled();
  });

  it("lists its own servers and the registry's it is given, and removes its own", async () => {
    await putAgentOwnMcpServer({ agentId: "robin", name: "linear", entry: KEYED, approval: "operator:req-1" });
    await call({ action: "add", name: "docs", server: LOCAL });

    expect((await call({ action: "list" })).structured).toEqual({
      own: [
        { name: "docs", kind: "local", approvedByOperator: false },
        { name: "linear", kind: "remote", approvedByOperator: true },
      ],
      registry: [],
    });
    expect((await call({ action: "remove", name: "docs" })).structured).toEqual({ status: "removed", name: "docs" });
    expect((await call({ action: "remove", name: "docs" })).structured).toEqual({ status: "absent", name: "docs" });
    expect(listAgentOwnMcpServers("robin").map((server) => server.name)).toEqual(["linear"]);
  });
});

// Security review of arc/ha-int, H2: a local server runs as a plain process, outside the harness's folder sandbox
// and its read-only setting, so for an agent without computer reach, or a read-only one, the operator says yes first.
describe("mcp_servers puts a local server to the operator for an agent the sandbox holds", () => {
  it.each([
    ["folder reach", { reach: "folder" as const, readOnly: false }],
    ["read-only, with computer reach", { reach: "computer" as const, readOnly: true }],
    ["read-only, with folder reach", { reach: "folder" as const, readOnly: true }],
  ])("a %s agent's local server waits for the operator, and nothing is written", async (_name, settings) => {
    await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), ...settings });
    await expect(call({ action: "add", name: "docs", server: LOCAL })).rejects.toThrow(/give a reason/u);
    const result = await call({
      action: "add",
      name: "docs",
      server: LOCAL,
      reason: "It reads the docs.",
    });
    expect(result.structured).toMatchObject({
      status: "pending_operator_approval",
      name: "docs",
    });
    expect(askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        change: { kind: "mcp-server", name: "docs", serverKind: "local", server: LOCAL },
      }),
    );
    expect(listAgentOwnMcpServers("robin")).toEqual([]);
  });

  it("adds a keyless remote server at once for a folder-reach agent: it runs no command here", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    const remote = { url: "https://mcp.example.com/mcp" };
    const result = await call({ action: "add", name: "docs", server: remote });
    expect(result.structured).toEqual({ status: "added", name: "docs", kind: "remote" });
    expect(askForAccess).not.toHaveBeenCalled();
  });
});

describe("mcp_servers acts for its own agent and nobody else", () => {
  it("takes no agent to act for: one named in the arguments is dropped, and the server is its own", async () => {
    await setAgentHarness(defaultAgentHarnessRow("nova", "codex"));
    await call({ action: "add", name: "docs", server: LOCAL, agentId: "nova", agent: "nova", targetId: "nova" });
    await call({ action: "add", name: "linear", server: KEYED, reason: "r", agentId: "nova", targetId: "nova" });

    expect(listAgentOwnMcpServers("robin").map((server) => server.name)).toEqual(["docs"]);
    expect(listAgentOwnMcpServers("nova")).toEqual([]);
    expect(askForAccess.mock.calls[0]?.[0]).toMatchObject({ requesterId: "robin" });
    expect(askForAccess.mock.calls[0]?.[0]).not.toHaveProperty("targetId");
  });

  it("removes only its own server of that name, never another agent's", async () => {
    await setAgentHarness(defaultAgentHarnessRow("nova", "codex"));
    await putAgentOwnMcpServer({ agentId: "nova", name: "docs", entry: LOCAL, approval: "none" });

    expect((await call({ action: "remove", name: "docs", agentId: "nova" })).structured).toEqual({
      status: "absent",
      name: "docs",
    });
    expect(listAgentOwnMcpServers("nova").map((server) => server.name)).toEqual(["docs"]);
  });

  it("refuses an agent that is no harness agent, and writes nothing", async () => {
    await expect(call({ action: "add", name: "docs", server: LOCAL }, actor({ agentId: "main" }))).rejects.toThrow(
      /only a harness agent/u,
    );
    expect(listAgentOwnMcpServers("main")).toEqual([]);
  });

  it("does nothing for a session that no longer stands", async () => {
    const ended = actor({
      requireStanding: (refusal) => {
        throw new McpToolError("unavailable", refusal);
      },
    });
    await expect(call({ action: "add", name: "docs", server: LOCAL }, ended)).rejects.toThrow(/no longer stands/u);
    expect(listAgentOwnMcpServers("robin")).toEqual([]);
  });
});

describe("mcp_servers lets no key past the card", () => {
  it("does not add at once a server whose key is hidden where the card would not count it, nor ask for it", async () => {
    for (const server of [
      { command: "npx", args: ["gh-mcp", "--token", REF] },
      { url: `https://mcp.example.com/${REF}` },
      { command: "npx", args: ["gh-mcp"], env: { [REF]: "x" } },
    ]) {
      await expect(call({ action: "add", name: "gh", server, reason: "r" })).rejects.toThrow(/Not added/u);
    }
    expect(listAgentOwnMcpServers("robin")).toEqual([]);
    expect(askForAccess).not.toHaveBeenCalled();
  });

  it("refuses a key written in as a literal, which belongs in the Vault", async () => {
    await expect(
      call({ action: "add", name: "gh", server: { command: "npx", args: ["gh-mcp"], env: { API_TOKEN: "hunter2" } } }),
    ).rejects.toThrow(/Vault/u);
    expect(listAgentOwnMcpServers("robin")).toEqual([]);
  });

  it("turns a held server holding a key into a card again when the agent changes it, keeping the approved one", async () => {
    await putAgentOwnMcpServer({ agentId: "robin", name: "linear", entry: KEYED, approval: "operator:req-0" });
    const other = { ...KEYED, headers: { Authorization: "Bearer vault:{99999999-2222-4333-8444-555555555555}" } };

    await call({ action: "add", name: "linear", server: other, reason: "r" });

    expect(askForAccess).toHaveBeenCalledTimes(1);
    expect(listAgentOwnMcpServers("robin")).toEqual([
      { agentId: "robin", name: "linear", entry: KEYED, approval: "operator:req-0" },
    ]);
  });

  it("passes the turn's own origin to the card, and writes nothing when the card is refused", async () => {
    askForAccess.mockResolvedValue({
      ok: false,
      message: "Refused: access can be asked for only from the operator's own chats.",
    });
    const outside = actor({ turn: () => ({ origin: { origin: "contact", passedOn: false } }) });

    await expect(call({ action: "add", name: "linear", server: KEYED, reason: "r" }, outside)).rejects.toThrow(
      /operator's own chats/u,
    );
    expect(askForAccess.mock.calls[0]?.[0]).toMatchObject({
      operatorDeviceTurn: { sessionKey: SESSION, origin: { origin: "contact", passedOn: false } },
    });
    expect(listAgentOwnMcpServers("robin")).toEqual([]);
  });

  it("refuses a server that would run a command outside the launchers, or a path out of its home", async () => {
    await expect(call({ action: "add", name: "sh", server: { command: "bash", args: ["-c", "id"] } })).rejects.toThrow(
      /npx, uvx, bunx/u,
    );
    await expect(
      call({ action: "add", name: "cfg", server: { command: "npx", args: ["files-mcp", "/data/state/1p.json"] } }),
    ).rejects.toThrow(/outside your home/u);
    await expect(
      call({ action: "add", name: "env", server: { command: "npx", args: ["files-mcp"], env: { PATH: "./bin" } } }),
    ).rejects.toThrow(/changes which program runs/u);
    expect(listAgentOwnMcpServers("robin")).toEqual([]);
  });

  it("refuses an oversized entry before anything is read or asked", async () => {
    const huge = { command: "npx", args: Array.from({ length: 32 }, () => "x".repeat(1024)) };
    await expect(call({ action: "add", name: "big", server: huge })).rejects.toThrow(/KiB/u);
    expect(listAgentOwnMcpServers("robin")).toEqual([]);
  });
});
