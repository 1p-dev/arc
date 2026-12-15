import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMachinesTool } from "../agents/tools/machines-tool.js";
import { projectScopeOf } from "../gateway/method-project-scope.js";
import { authorizeOperatorScopesForMethod, isAdminOnlyMethod, isReadMethod } from "../gateway/method-scopes.js";
import {
  createMachineSeatLimitHandlers,
  machineSeatLimitHandlers,
} from "../gateway/server-methods/machines-seat-limit.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { setLockServiceDepsForTests } from "../locks/service-state.js";
import { claimLock, lockStatus, releaseLock } from "../locks/service.js";
import { stopLockService } from "../locks/sweeper.js";
import { readLockClaim } from "../locks/validate.js";
import { setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { resolveMachineSeatLimitForResource } from "./seat-limit.js";
import { addMachine, setMachineSeatLimit, updateMachine } from "./service.js";
import { readMachine } from "./store.js";

let scratch = "";
const NOW = 1_765_000_000_000;
const delivered: Array<{ sessionKey: string }> = [];

const OPERATOR_CLIENT: GatewayClient = {
  connect: {
    client: {
      id: "player-one-control-ui",
      mode: "ui",
      version: "1.0.0",
      platform: "web",
    },
  } as GatewayClient["connect"],
  connId: "conn-op-1",
  clientIp: "127.0.0.1",
};

const AGENT_CLIENT: GatewayClient = {
  connect: {
    client: {
      id: "gateway-client",
      displayName: "agent-tool",
      mode: "backend",
      version: "1.0.0",
      platform: "node",
    },
  } as GatewayClient["connect"],
  connId: "conn-agent-1",
  clientIp: "127.0.0.1",
};

async function callRpc(
  handlers: ReturnType<typeof createMachineSeatLimitHandlers>,
  params: Record<string, unknown>,
  client: GatewayClient | null,
) {
  let result: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  const handler = handlers["machines.seatLimit.set"];
  await handler({
    params,
    respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
      result = { ok, payload, error };
    },
    client,
    context: {},
  } as unknown as Parameters<typeof handler>[0]);
  return result!;
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "machine-seat-limit-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  delivered.length = 0;
  setLockServiceDepsForTests({
    now: () => NOW,
    deliver: async (params) => {
      delivered.push({ sessionKey: params.sessionKey });
      return { deliveryId: `d-${delivered.length}`, status: "queued" };
    },
  });
});

afterEach(() => {
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("optional per-machine seat ceiling (T-1214)", () => {
  it("classifies machines.seatLimit.set as ADMIN-scoped instance-wide handler", () => {
    expect("machines.seatLimit.set" in machineSeatLimitHandlers).toBe(true);
    expect(isAdminOnlyMethod("machines.seatLimit.set")).toBe(true);
    expect(isReadMethod("machines.seatLimit.set")).toBe(false);
    expect(authorizeOperatorScopesForMethod("machines.seatLimit.set", ["operator.write"])).toEqual({
      allowed: false,
      missingScope: "operator.admin",
    });
    expect(authorizeOperatorScopesForMethod("machines.seatLimit.set", ["operator.admin"])).toEqual({
      allowed: true,
    });
    expect(projectScopeOf("machines.seatLimit.set")).toEqual({ scope: "instance" });
  });

  it("leaves unset machines completely unconstrained (D-95190464dc7b) and enforces ceiling when set", async () => {
    const deps = { now: () => NOW, sessionLabel: () => undefined };
    await addMachine({ name: "work-wsl", kind: "sidekick", nodeId: "node-1", notes: "" }, "main", deps);

    // Default is unset (undefined).
    expect(readMachine("work-wsl")?.seatLimit).toBeUndefined();
    expect(resolveMachineSeatLimitForResource("machine:work-wsl")).toBeUndefined();

    const sharedClaim = readLockClaim({ resource: "machine:work-wsl", kind: "shared", reason: "coding" });
    if ("error" in sharedClaim) {
      throw new Error(sharedClaim.error);
    }

    // Without a ceiling, three shared claims all hold immediately.
    expect((await claimLock({ sessionKey: "agent:c:acp:s1", agentId: "c" }, sharedClaim, { queue: true })).status).toBe(
      "held",
    );
    expect((await claimLock({ sessionKey: "agent:c:acp:s2", agentId: "c" }, sharedClaim, { queue: true })).status).toBe(
      "held",
    );
    expect((await claimLock({ sessionKey: "agent:c:acp:s3", agentId: "c" }, sharedClaim, { queue: true })).status).toBe(
      "held",
    );

    // Release s3, then set ceiling to 2: s1 and s2 stay held, a new claim (even asking for seats: 10) queues.
    await releaseLock("agent:c:acp:s3", "machine:work-wsl");
    const setRes = await setMachineSeatLimit("work-wsl", 2, "main", deps);
    expect(setRes).toMatchObject({ ok: true, previousLimit: null, seatLimit: 2 });
    expect(resolveMachineSeatLimitForResource("machine:work-wsl")).toBe(2);

    const bigSeatsClaim = readLockClaim({
      resource: "machine:work-wsl",
      kind: "shared",
      seats: 10,
      reason: "heavy",
    });
    if ("error" in bigSeatsClaim) {
      throw new Error(bigSeatsClaim.error);
    }
    const q1 = await claimLock({ sessionKey: "agent:c:acp:s4", agentId: "c" }, bigSeatsClaim, { queue: true });
    expect(q1.status).toBe("queued");

    const q2 = await claimLock({ sessionKey: "agent:c:acp:s5", agentId: "c" }, bigSeatsClaim, { queue: true });
    expect(q2.status).toBe("queued");

    // Releasing s1 promotes ONLY s4 (still capped at 2); s5 remains waiting.
    await releaseLock("agent:c:acp:s1", "machine:work-wsl");
    const boardAfterRelease = await lockStatus("machine:work-wsl");
    expect(
      boardAfterRelease
        .filter((e) => e.state === "held")
        .map((e) => e.sessionKey)
        .toSorted(),
    ).toEqual(["agent:c:acp:s2", "agent:c:acp:s4"]);
    expect(boardAfterRelease.filter((e) => e.state === "waiting").map((e) => e.sessionKey)).toEqual(["agent:c:acp:s5"]);

    // Raising the ceiling via RPC from 2 to 4 immediately promotes s5 and wakes it.
    const handlers = createMachineSeatLimitHandlers({ now: () => NOW });
    const raised = await callRpc(handlers, { name: "work-wsl", limit: 4 }, OPERATOR_CLIENT);
    expect(raised).toEqual({ ok: true, payload: { ok: true, name: "work-wsl", seatLimit: 4 } });

    const boardAfterRaise = await lockStatus("machine:work-wsl");
    expect(
      boardAfterRaise
        .filter((e) => e.state === "held")
        .map((e) => e.sessionKey)
        .toSorted(),
    ).toEqual(["agent:c:acp:s2", "agent:c:acp:s4", "agent:c:acp:s5"]);
    expect(delivered.some((d) => d.sessionKey === "agent:c:acp:s5")).toBe(true);

    // Ordinary machine update preserves seatLimit.
    await updateMachine({ name: "work-wsl", address: {}, notes: "updated note" }, "main", deps);
    expect(readMachine("work-wsl")?.seatLimit).toBe(4);

    // Clearing back to null removes the ceiling.
    const cleared = await callRpc(handlers, { name: "work-wsl", limit: null }, OPERATOR_CLIENT);
    expect(cleared).toEqual({ ok: true, payload: { ok: true, name: "work-wsl", seatLimit: null } });
    expect(readMachine("work-wsl")?.seatLimit).toBeUndefined();
  });

  it("gates machines.seatLimit.set to operator callers and validates bounds", async () => {
    const handlers = createMachineSeatLimitHandlers({ now: () => NOW });

    // Refuses non-operator callers (null client and agent-tool client).
    expect((await callRpc(handlers, { name: "local", limit: 4 }, null)).ok).toBe(false);
    const agentDenied = await callRpc(handlers, { name: "local", limit: 4 }, AGENT_CLIENT);
    expect(agentDenied.ok).toBe(false);
    expect(agentDenied.payload).toMatchObject({ code: "needs_operator_confirmation" });

    // Refuses invalid limits and unknown machines.
    expect((await callRpc(handlers, { name: "local", limit: 0 }, OPERATOR_CLIENT)).ok).toBe(false);
    expect((await callRpc(handlers, { name: "local", limit: 1001 }, OPERATOR_CLIENT)).ok).toBe(false);
    expect((await callRpc(handlers, { name: "local", limit: 1.5 }, OPERATOR_CLIENT)).ok).toBe(false);
    expect((await callRpc(handlers, { name: "missing-box", limit: 4 }, OPERATOR_CLIENT)).ok).toBe(false);

    // Works on local (creates local row cleanly) and clears back to null.
    expect(await callRpc(handlers, { name: "local", limit: 6 }, OPERATOR_CLIENT)).toEqual({
      ok: true,
      payload: { ok: true, name: "local", seatLimit: 6 },
    });
    expect(readMachine("local")?.seatLimit).toBe(6);
  });

  it("exposes set_seat_limit action on machines agent tool with parity and sandbox refusal", async () => {
    const tool = createMachinesTool({
      sessionKey: "agent:main:chat:1",
      deps: { now: () => NOW, sessionLabel: () => undefined, listNodes: async () => [] },
    });

    const setResult = await tool.execute("call-1", { action: "set_seat_limit", name: "local", limit: 12 });
    const parsed = JSON.parse((setResult.content[0] as { text: string }).text) as {
      status: string;
      name: string;
      seatLimit: number | null;
    };
    expect(parsed).toMatchObject({ status: "ok", name: "local", seatLimit: 12 });
    expect(readMachine("local")?.seatLimit).toBe(12);

    const clearResult = await tool.execute("call-2", { action: "set_seat_limit", name: "local", limit: null });
    const parsedClear = JSON.parse((clearResult.content[0] as { text: string }).text) as {
      status: string;
      seatLimit: number | null;
    };
    expect(parsedClear).toMatchObject({ status: "ok", seatLimit: null });
    expect(readMachine("local")?.seatLimit).toBeUndefined();

    // Sandboxed session is refused.
    const sandboxed = createMachinesTool({
      sessionKey: "agent:main:chat:2",
      sandboxed: true,
      deps: { now: () => NOW, sessionLabel: () => undefined, listNodes: async () => [] },
    });
    const refused = await sandboxed.execute("call-3", { action: "set_seat_limit", name: "local", limit: 4 });
    expect((refused.content[0] as { text: string }).text).toContain("sandbox_forbidden");
  });
});
