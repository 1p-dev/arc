import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSessionTarget } from "../../sessions/session-target.js";

/**
 * The agent's row is where a session learns its sign-in home: the start puts it on the computer the session
 * runs on (its launch environment and sign-in hook read it there), and the route passes it to the start gate. A row with
 * no home starts in the account's own home, as before.
 */

const state = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  handOverCalls: [] as Array<Record<string, unknown>>,
  mcpCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../agents/agent-harness/store.js", () => ({
  getAgentHarness: () => state.row,
}));
vi.mock("../../agents/agent-harness/start-target.js", () => ({
  resolveHarnessAgentTarget: () => ({
    kind: "harness",
    target: {
      harness: state.row?.harness,
      home: "/state/agents/agy-two",
      machine: { name: "wsl-box", nodeId: "node-wsl" },
      row: state.row,
    },
  }),
}));
vi.mock("../../agents/agent-harness/hand-over.js", () => ({
  buildHarnessHandOver: async (input: Record<string, unknown>) => {
    state.handOverCalls.push(input);
    return { cwd: "/state/agents/agy-two", systemPrompt: "hand-over", inArc: false };
  },
}));
vi.mock("./harness-mcp-session.js", () => ({
  harnessAgentSessionMcpServers: async (input: Record<string, unknown>) => {
    state.mcpCalls.push(input);
    return { servers: [], notices: [] };
  },
}));

const { readHarnessAgentRouting, readHarnessSessionStart } = await import("./manager.hand-over.js");

const SESSION = "agent:agy-two:acp:11111111-2222-3333-4444-555555555555";
const cfg = {} as PlayerOneConfig;

function row(overrides: Record<string, unknown>) {
  state.row = { harness: "antigravity", machine: "wsl-box", reach: "folder", readOnly: false, ...overrides };
}

describe("an agent's sign-in home from its row to its session", () => {
  beforeEach(() => {
    state.row = undefined;
    state.handOverCalls = [];
    state.mcpCalls = [];
  });

  it("puts the row's home on the computer the session starts on", async () => {
    row({ signInHome: "agy2-home" });
    const start = await readHarnessSessionStart({ cfg, sessionKey: SESSION, cwd: undefined });
    expect(start.computer).toEqual({ name: "wsl-box", nodeId: "node-wsl", reach: "folder", home: "agy2-home" });
  });

  it("starts an agent with no home in the account's own home", async () => {
    row({ signInHome: null });
    const start = await readHarnessSessionStart({ cfg, sessionKey: SESSION, cwd: undefined });
    expect(start.computer).toEqual({ name: "wsl-box", nodeId: "node-wsl", reach: "folder" });
  });

  it("gives the start gate the row's home with its machine, and none without a machine", async () => {
    row({ signInHome: "agy2-home" });
    expect(await readHarnessAgentRouting(SESSION)).toEqual({ machine: "wsl-box", signInHome: "agy2-home" });
    row({ signInHome: null });
    expect(await readHarnessAgentRouting(SESSION)).toEqual({ machine: "wsl-box" });
    row({ machine: null, signInHome: "agy2-home" });
    expect(await readHarnessAgentRouting(SESSION)).toEqual({});
  });

  it("reads the session's recorded sessionTarget harness for hand-over and MCP, and omits computer.home for endpoint harnesses", async () => {
    row({ harness: "claude", signInHome: "stale-home" });
    const built = createSessionTarget({
      sessionKey: SESSION,
      kind: "harness",
      harness: "codex",
      place: { kind: "sidekick", name: "wsl-box", nodeId: "node-wsl" },
      recordedAt: 1,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const entry = {
      sessionId: "s-sw",
      updatedAt: 1,
      sessionTarget: built.target,
    };
    const routing = await readHarnessAgentRouting(SESSION, { cfg, entry });
    expect(routing).toEqual({ machine: "wsl-box" });
    const start = await readHarnessSessionStart({ cfg, sessionKey: SESSION, cwd: undefined, entry });
    expect(start.computer).toEqual({ name: "wsl-box", nodeId: "node-wsl", reach: "folder" });
    expect(state.handOverCalls).toEqual([expect.objectContaining({ harness: "codex" })]);
    expect(state.mcpCalls).toEqual([expect.objectContaining({ harness: "codex" })]);
  });
});
