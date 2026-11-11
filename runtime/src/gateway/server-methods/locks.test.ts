/**
 * `locks.status` and `locks.break`: the operator's view of the lock pool and
 * the break, which releases a holder with a recorded reason and wakes it. The
 * scopes (read and admin) are pinned by `server-methods-list.test.ts` and the
 * method-scope table; this file pins what the handlers do with their input.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock } from "../../locks/service.js";
import { stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { isAdminOnlyMethod, isReadMethod } from "../method-scopes.js";
import { locksHandlers } from "./locks.js";

let scratch = "";
const delivered: unknown[] = [];

async function call(method: string, params: Record<string, unknown>) {
  let result: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  const respond = (ok: boolean, payload?: unknown, error?: { message?: string }) => {
    result = { ok, payload, error };
  };
  const handler = locksHandlers[method];
  await handler({ params, respond, client: null } as unknown as Parameters<typeof handler>[0]);
  if (!result) {
    throw new Error("handler did not respond");
  }
  return result;
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "locks-rpc-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  delivered.length = 0;
  setLockServiceDepsForTests({
    deliver: async (params) => {
      delivered.push(params);
      return { deliveryId: "d", status: "queued" };
    },
  });
  const input = readLockClaim({ resource: "deploy-mai", reason: "deploy #9" });
  if ("error" in input) {
    throw new Error(input.error);
  }
  await claimLock({ sessionKey: "agent:main:a", agentId: "main" }, input, { queue: false });
});

afterEach(() => {
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("locks.* gateway methods", () => {
  it("status is a read and break is the admin's", () => {
    expect(isReadMethod("locks.status")).toBe(true);
    expect(isAdminOnlyMethod("locks.break")).toBe(true);
    expect(isAdminOnlyMethod("locks.status")).toBe(false);
  });

  it("status shows who holds what and why", async () => {
    const result = await call("locks.status", {});
    expect(result.ok).toBe(true);
    expect((result.payload as { locks: unknown[] }).locks).toEqual([
      expect.objectContaining({ resource: "deploy-mai", sessionKey: "agent:main:a", reason: "deploy #9" }),
    ]);
  });

  it("break needs a reason and a one-line resource", async () => {
    expect((await call("locks.break", { resource: "deploy-mai" })).ok).toBe(false);
    expect((await call("locks.break", { resource: "deploy\nmai", reason: "x" })).ok).toBe(false);
    expect(delivered).toEqual([]);
  });

  it("break releases the holder, tells it the reason, and leaves the pool empty", async () => {
    const result = await call("locks.break", { resource: "Deploy-Mai", reason: "stuck deploy" });
    expect(result).toMatchObject({ ok: true, payload: { status: "broken" } });
    expect(delivered).toHaveLength(1);
    expect((await call("locks.status", {})).payload).toEqual({ locks: [] });
  });
});
