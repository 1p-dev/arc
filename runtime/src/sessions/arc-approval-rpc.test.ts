import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_TOOL_CLIENT_DISPLAY_NAME,
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../gateway/protocol/client-info.js";

/**
 * `arc.approve`: only the operator's own connection gives an arc their
 * go-ahead; an agent's tool, a plugin or a harness on the runtime's backend
 * client is refused `operator_only`, and anyone may withdraw it. It is given
 * at the arc's top only.
 */

const store = vi.hoisted(() => ({
  entries: new Map<string, Record<string, unknown>>(),
  writes: [] as { sessionKey: string; approved: boolean }[],
}));

vi.mock("../gateway/session-utils.lookup.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({ canonicalKey: sessionKey, entry: store.entries.get(sessionKey) }),
}));

vi.mock("./arc-approval.js", () => ({
  writeArcApproval: async (params: { sessionKey: string; approved: boolean; now: number }) => {
    store.writes.push({ sessionKey: params.sessionKey, approved: params.approved });
    const entry = store.entries.get(params.sessionKey);
    if (!entry) {
      return null;
    }
    const changed = params.approved !== (entry.arcApprovedAt !== undefined);
    entry.arcApprovedAt = params.approved ? (entry.arcApprovedAt ?? params.now) : undefined;
    return { changed, ...(entry.arcApprovedAt !== undefined ? { arcApprovedAt: entry.arcApprovedAt } : {}) };
  },
}));

const { ARC_APPROVE_METHOD, createArcApprovalHandlers } = await import("./arc-approval-rpc.js");

const MAIN = "agent:main:main";
const MANAGER = "agent:main:mgr";

function client(id: string, mode: string, extra: Record<string, unknown> = {}) {
  return { connect: { client: { id, version: "4.0.30", platform: "test", mode, ...extra } } };
}

const dashboard = client(GATEWAY_CLIENT_IDS.WEBCHAT_UI, GATEWAY_CLIENT_MODES.WEBCHAT);
const operatorCli = client(GATEWAY_CLIENT_IDS.CLI, GATEWAY_CLIENT_MODES.CLI);
const agentTool = client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.BACKEND, {
  displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
});
const backend = client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.BACKEND, { displayName: "plugin" });
const harness = {
  ...client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, GATEWAY_CLIENT_MODES.BACKEND, { displayName: "my harness" }),
  internal: { apiKeyCaller: { keyId: "ak_1", scopes: ["mcp.owner"], allowedMethods: new Set([ARC_APPROVE_METHOD]) } },
};
const localCapability = { ...operatorCli, internal: { localRuntimeCapability: { id: "cap" } } };

async function approve(params: Record<string, unknown>, caller: unknown) {
  const respond = vi.fn();
  await createArcApprovalHandlers()[ARC_APPROVE_METHOD]({
    params,
    respond: respond as never,
    context: {} as never,
    client: caller as never,
    req: { type: "req", id: "req-1", method: ARC_APPROVE_METHOD },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, { details?: unknown } | undefined];
}

function mainRow(): Record<string, unknown> {
  const row = store.entries.get(MAIN);
  if (!row) {
    throw new Error("no main row");
  }
  return row;
}

beforeEach(() => {
  store.entries = new Map([
    [MAIN, { sessionId: "s-main", arcTeamsLed: ["team-a1b2"] }],
    [MANAGER, { sessionId: "s-mgr", spawnedBy: MAIN, arcTeam: "team-a1b2" }],
  ]);
  store.writes = [];
});

describe("arc.approve", () => {
  it("records the go-ahead on the arc's top session from the operator's dashboard or CLI", async () => {
    for (const caller of [dashboard, operatorCli]) {
      mainRow().arcApprovedAt = undefined;
      const [ok, answer] = await approve({ sessionKey: MAIN, approved: true }, caller);
      expect(ok).toBe(true);
      expect(answer).toMatchObject({ ok: true, approved: true, changed: true });
      expect(typeof store.entries.get(MAIN)?.arcApprovedAt).toBe("number");
    }
  });

  it("refuses an agent's tool, a plugin, a harness and a local runtime capability, and writes nothing", async () => {
    for (const caller of [agentTool, backend, harness, localCapability, undefined]) {
      const [ok, , error] = await approve({ sessionKey: MAIN, approved: true }, caller);
      expect(ok).toBe(false);
      expect(error?.details).toEqual({ reason: "operator_only" });
    }
    expect(store.writes).toEqual([]);
    expect(store.entries.get(MAIN)?.arcApprovedAt).toBeUndefined();
  });

  it("lets anyone withdraw it", async () => {
    mainRow().arcApprovedAt = 5;
    const [ok, answer] = await approve({ sessionKey: MAIN, approved: false }, agentTool);
    expect(ok).toBe(true);
    expect(answer).toMatchObject({ ok: true, approved: false, changed: true });
    expect(store.entries.get(MAIN)?.arcApprovedAt).toBeUndefined();
  });

  it("gives it only at the arc's top, and refuses a param it does not take", async () => {
    const [, below] = await approve({ sessionKey: MANAGER, approved: true }, dashboard);
    expect(below).toMatchObject({ ok: false, code: "not_arc_top" });
    const [, unknown] = await approve({ sessionKey: "agent:main:nobody", approved: true }, dashboard);
    expect(unknown).toMatchObject({ ok: false, code: "unknown_session" });
    const [ok] = await approve({ sessionKey: MAIN, approved: true, arcApprovedAt: 1 }, dashboard);
    expect(ok).toBe(false);
    expect(store.writes).toEqual([]);
  });
});
