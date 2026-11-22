import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessReachRequestChange } from "../../canon/permission-requests-harness-reach.js";
import { normalizePermissionRequestChange } from "../../canon/permission-requests.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MachineRecord } from "../../machines/types.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../permission-requests/registry.js";
import { askForAccess, createPermissionRequestTool } from "../tools/permission-request-tool.js";
import type { OperatorDeviceTurn } from "../tools/policy/operator-devices.js";
import { applyHarnessReachRequest, checkHarnessReachRequest, harnessReachRequestStale } from "./reach-request.js";
import { scopeOf } from "./scope.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "./store.js";
import { type HarnessUpdateDeps, updateHarnessAgent } from "./update.js";

/**
 * The `harness-reach` card (Frank's ruling, 21 Nov 2026): an agent widening a
 * harness agent on a paired computer from its folder to anything waits for the
 * operator's yes. Through the real permission registry and `askForAccess`:
 * one card however often it is asked, none from a chat that is not the
 * operator's, and the operator's yes writes the change only while the card
 * still describes the agent as it is.
 */

const MACHINES: Record<string, MachineRecord> = {
  "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
  "lab-mac": { name: "lab-mac", kind: "sidekick", nodeId: "node-8", setup: [], notes: "" },
};
const CHANGE: HarnessReachRequestChange = {
  kind: "harness-reach",
  from: "folder",
  to: "anything",
  machine: "runner-host",
};
const MAIN = "agent:main:main";
const OWN_TURN = { sessionKey: MAIN, agentId: "main", origin: { origin: "operator" as const, passedOn: false } };
const CONTACT_TURN = {
  sessionKey: "agent:main:telegram:direct:555",
  agentId: "main",
  origin: { origin: "contact" as const, passedOn: false },
};

let rows: Record<string, AgentHarnessRow>;
const delivered = vi.fn(async (_params: { input: { text?: string } }) => {});

function deps(): HarnessUpdateDeps {
  return {
    isTurnFromInside: () => true,
    mayStartHarness: async () => true,
    isSessionSandboxed: () => false,
    config: () => ({ mcp: { servers: {} } }) as unknown as PlayerOneConfig,
    readMachine: (name) => MACHINES[name],
    getHarness: (agentId) => rows[agentId],
    setHarness: async (row) => {
      rows[row.agentId] = row;
    },
    announce: () => {},
    endSessions: async () => 0,
    askForAccess,
  };
}

async function widen(turn: OperatorDeviceTurn = OWN_TURN, sessionKey = MAIN) {
  return await updateHarnessAgent(
    {
      agentId: "robin",
      patch: { mayChange: "anything" },
      editor: { kind: "agent", sessionKey, runId: "run-1" },
      reason: "it installs the build tools",
      operatorDeviceTurn: turn,
    },
    deps(),
  );
}

beforeEach(() => {
  resetPermissionRequestsForTests();
  delivered.mockClear();
  rows = { robin: { ...defaultAgentHarnessRow("robin", "claude"), machine: "runner-host" } };
  configurePermissionRequests({
    describeAgent: async (id) =>
      id === "main" || id === "robin" ? { id, name: id === "main" ? "Nova" : "Robin", sandboxed: false } : null,
    checkChange: async (target, change) =>
      change.kind === "harness-reach" ? checkHarnessReachRequest(target.id, change, deps()) : null,
    apply: async (record) => {
      if (record.change.kind === "harness-reach") {
        await applyHarnessReachRequest({ agentId: record.targetId, change: record.change }, deps());
      }
    },
    appendPassive: async () => {},
    deliverTurn: delivered,
  });
});

afterEach(() => resetPermissionRequestsForTests());

describe("an agent widening a harness agent on a paired computer", () => {
  it("raises one card, asked again is the same card, and nothing changes until the operator says yes", async () => {
    const first = await widen();
    expect(first).toMatchObject({ ok: true, asked: { alreadyAsked: false }, changed: [] });
    const again = await widen();
    expect(again).toMatchObject({ ok: true, asked: { alreadyAsked: true } });
    const pending = listPermissionRequests({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ requesterId: "main", targetId: "robin", change: CHANGE });
    expect(pending[0]?.question).toBe(
      "Nova asks to let Robin change anything on runner-host: install tools and change any file there, with its sandbox off",
    );
    expect(first.ok && first.asked?.requestId).toBe(pending[0]?.id);
    expect(scopeOf(rows.robin)).toBe("folder");

    const answered = await resolvePermissionRequest({ id: pending[0].id, decision: "approve", resolvedBy: "operator" });
    expect(answered.ok).toBe(true);
    expect(rows.robin).toMatchObject({ machine: "runner-host", reach: "computer", readOnly: false });
    expect(delivered.mock.calls.at(-1)?.[0].input.text).toContain("Robin may change anything on runner-host");
  });

  it("changes nothing on a no", async () => {
    await widen();
    const [card] = listPermissionRequests({ status: "pending" });
    await resolvePermissionRequest({ id: card.id, decision: "deny", resolvedBy: "operator" });
    expect(scopeOf(rows.robin)).toBe("folder");
  });

  // Hostile: a contact on a channel could otherwise talk an agent into asking the operator for this.
  it("asks nothing from a chat that is not the operator's", async () => {
    const result = await widen(CONTACT_TURN, CONTACT_TURN.sessionKey);
    expect(result).toMatchObject({ ok: false, error: "operator_only" });
    expect(listPermissionRequests()).toEqual([]);
    expect(scopeOf(rows.robin)).toBe("folder");
  });

  // Hostile: the card is for the agent as it was asked; the operator's yes to a card gone stale writes nothing.
  it.each([
    ["moved to another computer", (row: AgentHarnessRow) => ({ ...row, machine: "lab-mac" })],
    ["moved to this installation", (row: AgentHarnessRow) => ({ ...row, machine: null })],
    ["made read-only since", (row: AgentHarnessRow) => ({ ...row, readOnly: true })],
    ["given anything by the operator since", (row: AgentHarnessRow) => ({ ...row, reach: "computer" as const })],
  ])("writes nothing on a yes to a card gone stale: %s", async (_what, since) => {
    await widen();
    const [card] = listPermissionRequests({ status: "pending" });
    rows.robin = since(rows.robin);
    const before = { ...rows.robin };
    const answered = await resolvePermissionRequest({ id: card.id, decision: "approve", resolvedBy: "operator" });
    expect(answered).toMatchObject({ ok: false, reason: expect.stringMatching(/^Nothing was changed: /u) });
    expect(rows.robin).toEqual(before);
  });

  it("writes nothing on a yes once the agent is gone", async () => {
    await widen();
    const [card] = listPermissionRequests({ status: "pending" });
    delete rows.robin;
    const answered = await resolvePermissionRequest({ id: card.id, decision: "approve", resolvedBy: "operator" });
    expect(answered).toMatchObject({ ok: false, reason: "Nothing was changed: robin is no longer a harness agent." });
    expect(rows.robin).toBeUndefined();
  });
});

describe("where a harness-reach card may come from", () => {
  // Hostile: permission_request asks only for its own kinds, so it is no way round the update's checks.
  it("is never permission_request", async () => {
    const tool = createPermissionRequestTool({ agentId: "main", sessionKey: MAIN, operatorDeviceTurn: OWN_TURN });
    const result = await tool.execute("call", { agentId: "robin", ...CHANGE, reason: "r" });
    expect(JSON.stringify(result)).toContain("Refused: this tool asks for mode, tools, workspaces, sandbox-admin");
    expect(listPermissionRequests()).toEqual([]);
  });

  it("carries only the one widening, on a computer named as the machines list names one", () => {
    expect(normalizePermissionRequestChange({ ...CHANGE })).toEqual({ ok: true, change: CHANGE });
    for (const raw of [
      { ...CHANGE, from: "nothing" },
      { ...CHANGE, to: "folder" },
      { ...CHANGE, machine: "../etc" },
      { ...CHANGE, machine: "" },
      { ...CHANGE, machine: 7 },
    ]) {
      expect(normalizePermissionRequestChange(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });

  it("stands only while the agent changes its folder on that computer and the widening still needs the operator", () => {
    const row = rows.robin;
    expect(harnessReachRequestStale(row, "robin", CHANGE)).toBeNull();
    expect(harnessReachRequestStale(undefined, "robin", CHANGE)).toContain("no longer a harness agent");
    expect(harnessReachRequestStale({ ...row, machine: "lab-mac" }, "robin", CHANGE)).toContain("no longer runs");
    expect(harnessReachRequestStale({ ...row, readOnly: true }, "robin", CHANGE)).toContain("only its folder");
    expect(harnessReachRequestStale({ ...row, reach: "computer" }, "robin", CHANGE)).toContain("only its folder");
    expect(harnessReachRequestStale({ ...row, machine: null }, "robin", { ...CHANGE, machine: "" })).not.toBeNull();
  });
});
