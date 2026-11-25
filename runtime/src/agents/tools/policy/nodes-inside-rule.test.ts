/**
 * Every `nodes` action but an allow-list of harmless ones (listing the nodes and their status) is PC reach under the
 * inside rule (the trust manager's ruling of 24 Nov 2026, 08:28, narrowing Lyra's of 08:25): running, invoking and
 * input, and reading the screen, the camera, the location, files and notifications too. Each such call asks
 * `insideTurnDrives`, as exec with `host: "node"` does. An action the allow-list does not name, a new or made-up one
 * included, is refused by default.
 *
 * The outside cases are the reviewer's stated proofs (review/pr208-proofs @ ab3675db07). Its second assertion read the
 * gate without `turnAct`; here it reads the check the nodes tool's call actually meets
 * (`withOperatorDeviceCheckAtCall` with `nodesCallReachesComputer`, as `player-one-tools.ts` wraps it).
 */
import { describe, expect, it, vi } from "vitest";
import type { TurnOrigin } from "../../../sessions/message-origin.js";
import type { AnyAgentTool } from "../common.js";

vi.mock("../../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));
vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));
vi.mock("../../../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string) => sessionKey,
}));
vi.mock("../../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-origin.js")>()),
  readSessionSharedChat: () => false,
}));

const { resolveOperatorDeviceDenial, withOperatorDeviceCheckAtCall } = await import("./operator-devices.js");
const { nodesCallReachesComputer } = await import("../nodes-reach.js");

const SESSION = "agent:main:main";
const INSIDE_AGENT = "agent:arc-orch:subagent:a2a-lyra";

const outside: Array<[string, TurnOrigin]> = [
  ["a webhook arriving directly", { origin: "hook", passedOn: false }],
  ["an API client arriving directly", { origin: "api", passedOn: false }],
  ["a scheduled job with no inside maker", { origin: "cron", passedOn: false }],
  ["a system entry whose origin only its door gave", { origin: "operator", passedOn: false, doorDefault: true }],
  ["a turn whose records would not read", { origin: "operator", passedOn: false, unreadable: true }],
];

/** The nodes tool as the tool set wraps it, with a stand-in for its own body that records what reached it. */
function wrappedNodes(sessionKey: string, origin: TurnOrigin) {
  const reached: unknown[] = [];
  const tool = {
    name: "nodes",
    label: "Nodes",
    description: "",
    parameters: {},
    execute: async (_id: string, params: unknown) => {
      reached.push(params);
      return { content: [], details: {} };
    },
  } as unknown as AnyAgentTool;
  return { reached, tool: withOperatorDeviceCheckAtCall({ sessionKey, origin }, tool, nodesCallReachesComputer) };
}

const call = (tool: AnyAgentTool, params: Record<string, unknown>) =>
  (tool.execute as (id: string, params: unknown) => Promise<unknown>)("call-1", params);

describe("system.run on the paired computer through the nodes tool", () => {
  for (const [name, origin] of outside) {
    it(`${name}: the inside rule refuses exec on the paired computer`, () => {
      expect(resolveOperatorDeviceDenial({ sessionKey: SESSION, origin, turnAct: true })).toBeDefined();
    });
    it(`${name}: and so does the nodes tool's run, invoke and input, before anything reaches the computer`, async () => {
      const { reached, tool } = wrappedNodes(SESSION, origin);
      for (const action of [
        "run",
        "invoke",
        "input_type",
        "input_steps",
        "fs_write",
        "notify",
        "screen_capture",
        "camera_snap",
        "fs_read",
        "location_get",
        "describe",
        "a-made-up-action",
      ]) {
        await expect(call(tool, { action, node: "pc" })).rejects.toThrow(/Refused/);
      }
      expect(reached).toEqual([]);
    });
  }
});

describe("inside controls", () => {
  it("the operator's own turn and an inside agent's turn may still run on the computer", async () => {
    for (const sessionKey of [SESSION, INSIDE_AGENT]) {
      const { reached, tool } = wrappedNodes(sessionKey, { origin: "operator", passedOn: sessionKey !== SESSION });
      await call(tool, { action: "run", node: "pc", command: ["ls"] });
      await call(tool, { action: "invoke", node: "pc" });
      await call(tool, { action: "screen_capture", node: "pc" });
      expect(reached).toHaveLength(3);
    }
  });

  // One predicate (Bram's ruling 2 on #208): the nodes tool is no longer offered to, nor run for, a hook's or an API
  // client's turn, its listing actions included. Before, `status` and `devices` kept the older device rule.
  it("a hook's or an API client's turn no longer lists nodes or their status", async () => {
    for (const origin of [
      { origin: "hook", passedOn: false },
      { origin: "api", passedOn: false },
    ] satisfies TurnOrigin[]) {
      const { reached, tool } = wrappedNodes(SESSION, origin);
      await expect(call(tool, { action: "status" })).rejects.toThrow(/out of reach here/);
      await expect(call(tool, { action: "devices" })).rejects.toThrow(/out of reach here/);
      expect(reached).toHaveLength(0);
    }
  });

  it("fails closed: a call that names no action, or an action the allow-list does not name, reaches the computer", () => {
    expect(nodesCallReachesComputer({})).toBe(true);
    expect(nodesCallReachesComputer({ action: "a-made-up-action" })).toBe(true);
    expect(nodesCallReachesComputer({ action: " status " })).toBe(false);
    for (const action of ["status", "devices"]) {
      expect(nodesCallReachesComputer({ action })).toBe(false);
    }
  });
});
