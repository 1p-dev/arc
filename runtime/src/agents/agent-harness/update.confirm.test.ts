import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MachineRecord } from "../../machines/types.js";

/**
 * A-1127-07 (Frank, 27 Nov 2026 00:59 and 01:00): what only the operator set on a harness agent's page, a trusted
 * agent's call now confirms, in the step every tool's confirm takes (A-1126-37, `agents/confirm/`): the first call is
 * answered `confirm_required` with a token, and the same call with the token and a reason goes ahead and is recorded.
 * A sandboxed agent is still refused, and a call that cannot confirm keeps the refusal.
 */

const delivered: Array<{ sessionKey: string; type: string; text: string }> = [];
vi.mock("../confirm/record.runtime.js", () => ({
  deliverPassiveSystemEntry: async (entry: { sessionKey: string; type: string; text: string }) => {
    delivered.push(entry);
  },
}));

const { toolCallConfirmOf } = await import("../confirm/call.js");
const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { defaultAgentHarnessRow } = await import("./store.js");
const { updateHarnessAgent } = await import("./update.js");
const { planHarnessCreation } = await import("./creation.js");
type HarnessUpdateDeps = import("./update.js").HarnessUpdateDeps;
type AgentHarnessRow = import("./store.js").AgentHarnessRow;
type HarnessCreator = import("./creation.js").HarnessCreator;

const SERVERS = {
  docs: { url: "https://docs.example.com/mcp" },
  github: { command: "gh-mcp", env: { GITHUB_TOKEN: "vault:{item-1}" } },
};
const MACHINES: Record<string, MachineRecord> = {
  "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
  "lab-mac": { name: "lab-mac", kind: "sidekick", nodeId: "node-8", setup: [], notes: "" },
};

function deps(rows: Record<string, AgentHarnessRow>, sandboxed = false) {
  const writes: AgentHarnessRow[] = [];
  const using: HarnessUpdateDeps = {
    drives: () => true,
    mayStartHarness: async () => true,
    isSessionSandboxed: () => sandboxed,
    config: () => ({ mcp: { servers: SERVERS } }) as unknown as PlayerOneConfig,
    readMachine: (name) => MACHINES[name],
    getHarness: (agentId) => rows[agentId],
    setHarness: async (row) => {
      writes.push(row);
      rows[row.agentId] = row;
    },
    announce: () => {},
    endSessions: async () => 0,
    pinGate: { refusal: () => null, spend: () => true },
  };
  return { using, writes };
}

/** An agent's harness_agent_update call, as the tool makes its editor. */
function call(params: Record<string, unknown>, sessionKey = "agent:main:main", runId = "run-1"): HarnessCreator {
  return {
    kind: "agent",
    sessionKey,
    runId,
    confirm: { ...toolCallConfirmOf("harness_agent_update", params), items: [] },
  };
}

async function update(
  params: Record<string, unknown>,
  rows: Record<string, AgentHarnessRow>,
  opts: { editor?: HarnessCreator; sandboxed?: boolean } = {},
) {
  const made = deps(rows, opts.sandboxed);
  const result = await updateHarnessAgent(
    { agentId: "robin", patch: params.harness, editor: opts.editor ?? call(params) },
    made.using,
  );
  return { result, writes: made.writes };
}

function tokenOf(message: string): string {
  const found = /confirm: "(confirm-[^"]+)"/.exec(message);
  if (!found?.[1]) {
    throw new Error(`no token in: ${message}`);
  }
  return found[1];
}

const robin = (overrides: Partial<AgentHarnessRow> = {}): Record<string, AgentHarnessRow> => ({
  robin: { ...defaultAgentHarnessRow("robin", "claude"), ...overrides },
});

describe("a trusted agent confirming a harness agent's settings", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    delivered.length = 0;
  });

  it.each([
    ["the computer it runs on", { machine: "runner-host" }, robin(), "move it from this installation to runner-host"],
    [
      "letting a read-only agent change anything again",
      { mayChange: "anything" },
      robin({ readOnly: true }),
      "let it change anything again, though it was made read-only",
    ],
    [
      "anything on a paired computer",
      { mayChange: "anything" },
      robin({ machine: "lab-mac" }),
      "let it change anything on lab-mac, with its sandbox off on that computer",
    ],
    [
      "an MCP server that uses a secret",
      { mcpServers: ["github"] },
      robin(),
      "give it the MCP server 'github', which uses a secret the operator set",
    ],
  ])("asks it to confirm %s, writes nothing, then goes ahead with the token", async (_what, harness, rows, item) => {
    const params = { agentId: "robin", harness };
    const first = await update(params, rows);
    expect(first.result).toMatchObject({ ok: false, error: "confirm_required" });
    const message = (first.result as { message: string }).message;
    expect(message).toContain(`for robin, this harness_agent_update call would ${item}.`);
    expect(message).toContain("If you mean to make this change, send the same harness_agent_update call again");
    expect(message).toContain("The token works once, for this exact call, for the next 2 minutes.");
    expect(first.writes).toEqual([]);

    const issued = tokenOf(message);
    const second = await update({ ...params, confirm: issued, reason: "The operator asked for it in chat." }, rows);
    expect(second.result).toMatchObject({ ok: true, agentId: "robin" });
    expect(second.writes.length).toBeGreaterThan(0);
    // The Confirmed notice in the asking chat, with the reason.
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]?.sessionKey).toBe("agent:main:main");
  });

  it("takes a token once: the same call with a spent token is asked again, and writes nothing", async () => {
    const rows = robin();
    const params = { agentId: "robin", harness: { machine: "runner-host" } };
    const issued = tokenOf(((await update(params, rows)).result as { message: string }).message);
    await update({ ...params, confirm: issued, reason: "Needed on the build box." }, rows);
    // Moved back by the operator, and the agent tries the old token again.
    rows.robin = { ...rows.robin, machine: null };
    const again = await update({ ...params, confirm: issued, reason: "Needed on the build box." }, rows);
    expect(again.result).toMatchObject({ ok: false, error: "confirm_required" });
    expect((again.result as { message: string }).message).toContain(
      "The token sent was not taken: that token was already used, or is not one this gateway issued.",
    );
    expect(again.writes).toEqual([]);
  });

  it("never lets a token for one change make another", async () => {
    const rows = robin();
    const issued = tokenOf(
      ((await update({ agentId: "robin", harness: { machine: "runner-host" } }, rows)).result as { message: string })
        .message,
    );
    const other = await update(
      { agentId: "robin", harness: { machine: "lab-mac" }, confirm: issued, reason: "Same thing, really." },
      rows,
    );
    expect(other.result).toMatchObject({ ok: false, error: "confirm_required" });
    expect((other.result as { message: string }).message).toContain("that token was issued for a different call");
    expect(other.writes).toEqual([]);
  });

  it("asks for a reason without spending the token", async () => {
    const rows = robin();
    const params = { agentId: "robin", harness: { machine: "runner-host" } };
    const issued = tokenOf(((await update(params, rows)).result as { message: string }).message);
    const noReason = await update({ ...params, confirm: issued }, rows);
    expect(noReason.result).toMatchObject({ ok: false, error: "confirm_reason_required" });
    expect(noReason.writes).toEqual([]);
    const withReason = await update({ ...params, confirm: issued, reason: "Needed on the build box." }, rows);
    expect(withReason.result).toMatchObject({ ok: true });
  });

  it("still refuses a sandboxed agent, with no token", async () => {
    const result = await update({ agentId: "robin", harness: { machine: "runner-host" } }, robin(), {
      sandboxed: true,
    });
    expect(result.result).toMatchObject({ ok: false, error: "harness_creator_forbidden" });
    expect((result.result as { message: string }).message).not.toContain("confirm");
    expect(result.writes).toEqual([]);
  });

  it("keeps the refusal for a call that cannot confirm", async () => {
    const editor: HarnessCreator = { kind: "agent", sessionKey: "agent:main:main", runId: "run-1" };
    const result = await update({ agentId: "robin", harness: { machine: "runner-host" } }, robin(), { editor });
    expect(result.result).toMatchObject({ ok: false, error: "harness_machine_operator" });
    expect(result.writes).toEqual([]);
  });

  it("asks nothing for what an agent could always do", async () => {
    const result = await update(
      { agentId: "robin", harness: { mayChange: "anything", mcpServers: ["docs"] } },
      robin(),
    );
    expect(result.result).toMatchObject({ ok: true });
    expect(delivered).toEqual([]);
  });

  it("asks the same of agent_create's harness block, and makes it with the token", async () => {
    const params = {
      agentId: "wren",
      name: "Wren",
      harness: { name: "claude", machine: "runner-host", model: "anthropic/claude-opus-4-7" },
    };
    const editor = (extra: Record<string, unknown> = {}): HarnessCreator => ({
      kind: "agent",
      sessionKey: "agent:main:main",
      runId: "run-1",
      confirm: { ...toolCallConfirmOf("agent_create", { ...params, ...extra }), items: [] },
    });
    const made = deps({});
    const first = await planHarnessCreation({ harness: params.harness }, editor(), made.using);
    expect(first).toMatchObject({ ok: false, error: "confirm_required" });
    const message = (first as { message: string }).message;
    expect(message).toContain(
      "for the new harness agent, this agent_create call would move it from this installation to runner-host.",
    );
    const issued = tokenOf(message);
    const second = await planHarnessCreation(
      { harness: params.harness },
      editor({ confirm: issued, reason: "It builds on the build box." }),
      made.using,
    );
    expect(second).toMatchObject({ ok: true, plan: { row: { machine: "runner-host" } } });
  });
});
