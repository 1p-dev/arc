/**
 * The switch "Agents can ask to use models outside routing" (canon/agent-model-choice.ts) over its RPC: off by
 * default, on only by the operator, off freely by anyone, an agent included; and who chose a chat's route is kept
 * beside it. Real handlers over a real routing store.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeRoutingStore,
  getSessionRouteEntry,
  readAgentsMayAskOutsideRouting,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import { routingHandlers } from "./routing.js";
import type { GatewayClient } from "./types.js";

type Reply = [boolean, Record<string, unknown>?, { message?: string; details?: { reason?: string } }?];

function client(id: string): GatewayClient {
  return { connect: { client: { id, version: "1", platform: "test", mode: "ui" } } } as GatewayClient;
}
const operatorUi = client("player-one-control-ui");
// An agent's tools reach the gateway over the loopback, as the runtime's own backend client.
const agentTool = client("gateway-client");

async function call(method: keyof typeof routingHandlers, params: unknown, who: GatewayClient) {
  const respond = vi.fn();
  await routingHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as Reply;
}

describe("the switch Agents can ask to use models outside routing", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-agents-may-ask-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is off by default, and routing.get says so", async () => {
    const [ok, payload] = await call("routing.get", {}, operatorUi);
    expect(ok).toBe(true);
    expect(payload?.agentsMayAskOutsideRouting).toBe(false);
  });

  it("is turned on by the operator, and an agent's call to turn it on is refused", async () => {
    const [refusedOk, , refusal] = await call("routing.agentsMayAsk.set", { on: true }, agentTool);
    expect(refusedOk).toBe(false);
    expect(refusal?.details?.reason).toBe("operator_only");
    expect(readAgentsMayAskOutsideRouting()).toBe(false);
    const [ok, payload] = await call("routing.agentsMayAsk.set", { on: true }, operatorUi);
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ agentsMayAskOutsideRouting: true, changed: true });
    expect((await call("routing.get", {}, operatorUi))[1]?.agentsMayAskOutsideRouting).toBe(true);
  });

  it("is turned off by an agent freely, as any move down", async () => {
    await call("routing.agentsMayAsk.set", { on: true }, operatorUi);
    const [ok, payload] = await call("routing.agentsMayAsk.set", { on: false }, agentTool);
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ agentsMayAskOutsideRouting: false, changed: true });
    expect(readAgentsMayAskOutsideRouting()).toBe(false);
  });
});

describe("who chose a chat's route", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-session-set-by-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("records the operator's route as theirs and an agent's as no one's, and reads the route back unchanged", async () => {
    const use = { models: ["openai/gpt-test"] };
    await call("routing.session.set", { sessionKey: "agent:main:chat-op", use }, operatorUi);
    await call("routing.session.set", { sessionKey: "agent:main:chat-agent", use }, agentTool);
    expect(getSessionRouteEntry("agent:main:chat-op")).toEqual({ use, setBy: "operator" });
    expect(getSessionRouteEntry("agent:main:chat-agent")).toEqual({ use });
    const [, read] = await call("routing.session.get", { sessionKey: "agent:main:chat-op" }, operatorUi);
    expect(read?.use).toEqual(use);
  });
});
