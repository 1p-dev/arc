import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnOrigin } from "../../../sessions/message-origin.js";

/**
 * Who reaches the Trash from a tool: the `trash` tool and the old session-recovery tools that trash, restore, delete
 * or rewire chats ask one gate, on the turn's own facts, with the real inside rule (`resolveOperatorDeviceDenial`). A contact's
 * DM, a group chat's stranger, another instance's chat, work passed on from any of them and a sandboxed agent are
 * refused before anything reaches the gateway; the operator's own chat goes through. Only the hosted-chat store, the
 * agent principal table and the gateway are doubled.
 */

const mocks = vi.hoisted(() => ({ reached: vi.fn() }));

vi.mock("../../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async () => {
    mocks.reached();
    throw new Error("reached the gateway");
  },
}));
vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (key: string) => key.includes(":hosted:"),
}));
vi.mock("../../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../policy/local-resource-principal.js")>()),
  agentHasLocalResourcePrincipal: (agentId: string) => agentId !== "public-bot",
  resolveAgentLocalResourcePrincipal: (agentId: string) => (agentId === "public-bot" ? "none" : "local"),
}));

const { applyOwnerOnlyToolPolicy } = await import("../../tool-policy.js");
const {
  createSessionsAdoptTool,
  createSessionsBatchTool,
  createSessionsDeleteTool,
  createSessionsRecoverAllTool,
  createSessionsRepointTool,
  createSessionsRestoreFromTrashTool,
} = await import("./session-recovery.js");
const { createTrashTool } = await import("./trash-tool.js");
const { trashTurnRefusal } = await import("./trash-turn-gate.js");
const { appInputProvenance } = await import("../../../apps/permissions/index.js");

type Ctx = Parameters<typeof trashTurnRefusal>[0];
type Execute = (id: string, params: Record<string, unknown>) => Promise<unknown>;

/** Each Trash tool, with a call that reaches the gateway once the gate lets it through. */
const TOOLS: ReadonlyArray<{
  name: string;
  build: (ctx: Ctx) => { execute: unknown };
  params: Record<string, unknown>;
}> = [
  { name: "oc_sessions_delete", build: createSessionsDeleteTool, params: { key: "agent:main:aa:victim" } },
  {
    name: "oc_sessions_restore_from_trash",
    build: createSessionsRestoreFromTrashTool,
    params: { key: "agent:main:aa:victim" },
  },
  {
    name: "oc_sessions_batch",
    build: createSessionsBatchTool,
    params: { ops: [{ do: "delete", key: "agent:main:aa:victim" }] },
  },
  {
    name: "oc_sessions_recover_all",
    build: createSessionsRecoverAllTool,
    params: { phase: "delete", actions: [{ do: "delete", key: "agent:main:aa:victim" }] },
  },
  {
    name: "oc_sessions_repoint",
    build: createSessionsRepointTool,
    params: { key: "agent:main:aa:victim", sessionId: "other-generation" },
  },
  {
    name: "oc_sessions_adopt",
    build: createSessionsAdoptTool,
    params: { key: "agent:main:aa:victim", sessionId: "planted-generation" },
  },
  { name: "trash", build: createTrashTool, params: { action: "restore", keys: ["agent:main:aa:victim"] } },
];

const MAIN_CHAT = "agent:main:main";
const turn = (origin: TurnOrigin, sessionKey = MAIN_CHAT, agentId = "main"): Ctx => ({
  agentId,
  sessionKey,
  operatorDeviceTurn: { sessionKey, agentId, origin },
});

/** Outside turns as the inside rule sees them (#208), a hook's and an API client's arriving directly included. */
const OUTSIDE: ReadonlyArray<[string, Ctx, string]> = [
  ["a webhook arriving directly", turn({ origin: "hook", passedOn: false }), "operator_only"],
  ["an API client arriving directly", turn({ origin: "api", passedOn: false }), "operator_only"],
  ["a contact's DM", turn({ origin: "contact", passedOn: false }, "agent:main:telegram:direct:555"), "operator_only"],
  [
    "a stranger in a group chat",
    turn({ origin: "contact", passedOn: false }, "agent:main:telegram:group:-100"),
    "operator_only",
  ],
  ["another instance's turn", turn({ origin: "remote", passedOn: false }), "operator_only"],
  ["work passed on with no origin", turn({ passedOn: true }), "operator_only"],
  [
    "the operator's words in a chat another instance hosts",
    turn({ origin: "operator", passedOn: false }, "agent:main:hosted:x"),
    "operator_only",
  ],
  [
    "a sandboxed agent",
    turn({ origin: "operator", passedOn: false }, "agent:public-bot:main", "public-bot"),
    "sandboxed_agent",
  ],
  ["a call that names no chat", { agentId: "main" }, "operator_only"],
  ["a call with no caller", { sessionKey: MAIN_CHAT }, "caller_identity_required"],
];

beforeEach(() => {
  mocks.reached.mockClear();
});

describe("the Trash tools' turn gate", () => {
  for (const [who, ctx, error] of OUTSIDE) {
    it(`refuses ${who} on every Trash tool, before the gateway`, async () => {
      expect(trashTurnRefusal(ctx)).toMatchObject({ status: "error", error });
      for (const tool of TOOLS) {
        const result = await (tool.build(ctx).execute as Execute)("call-1", { ...tool.params });
        expect(result, tool.name).toMatchObject({ status: "error", error });
      }
      expect(mocks.reached).not.toHaveBeenCalled();
    });
  }

  it("lets the operator's own chat through to the gateway on every Trash tool", async () => {
    const ctx = turn({ origin: "operator", passedOn: false });
    expect(trashTurnRefusal(ctx)).toBeNull();
    for (const tool of TOOLS) {
      mocks.reached.mockClear();
      const result = (await (tool.build(ctx).execute as Execute)("call-1", { ...tool.params })) as { error?: unknown };
      expect(["operator_only", "sandboxed_agent", "caller_identity_required"], tool.name).not.toContain(result.error);
      // The trash tool checks its keys against the Trash before any gateway call, and oc_sessions_adopt runs
      // directly on the in-process session-restore seam; the remaining recovery tools go straight to the gateway.
      if (tool.name !== "trash" && tool.name !== "oc_sessions_adopt") {
        expect(mocks.reached, tool.name).toHaveBeenCalled();
      }
    }
  });

  // An app on this installation is the operator (Frank, 24 Nov 2026, 23:02): its turn, stamped from its connection's mark
  // (`appInputProvenance`), reaches the Trash tools as the operator's own chat does.
  it("lets an Arc app's turn through, stamped as the runtime stamps it", () => {
    const app = {
      source: "arc" as const,
      scopeProjectId: "00000000-0000-0000-0000-000000000000",
      name: "arc-live",
      credential: `appcred_${"0".repeat(32)}`,
      mintedByOwner: true as const,
    }; // secret-scan-ok -- a test mark, not a value
    const origin = appInputProvenance(app).origin;
    expect(origin).toBe("operator");
    expect(trashTurnRefusal(turn({ origin, passedOn: false }))).toBeNull();
  });

  it("offers the recovery tools that trash, delete or rewire chats only to the owner, as the trash tool is", () => {
    const ctx = turn({ origin: "operator", passedOn: false });
    const built = TOOLS.map((tool) => tool.build(ctx) as unknown as { name: string; ownerOnly?: boolean });
    for (const tool of built) {
      expect(tool.ownerOnly, tool.name).toBe(true);
    }
    const tools = built as unknown as Parameters<typeof applyOwnerOnlyToolPolicy>[0];
    expect(applyOwnerOnlyToolPolicy(tools, false)).toEqual([]);
    expect(applyOwnerOnlyToolPolicy(tools, true).map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
  });
});
