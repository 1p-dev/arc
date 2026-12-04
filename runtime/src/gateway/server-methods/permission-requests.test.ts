/**
 * The operator's side of a permission request (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9): the card's Approve and Deny, and the
 * list of what is waiting. Both are admin-scoped; no agent tool reaches them.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configurePermissionRequests,
  PermissionRequestStaleError,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
} from "../../permission-requests/registry.js";
import { isAdminOnlyMethod } from "../method-scopes.js";
import { createPermissionRequestHandlers } from "./permission-requests.js";

const apply = vi.fn(async () => {});

async function call(method: string, params: Record<string, unknown>) {
  const handlers = createPermissionRequestHandlers();
  const responses: Array<{
    ok: boolean;
    payload?: unknown;
    error?: { message?: string; details?: { reason?: string; what?: string } };
  }> = [];
  await handlers[method]?.({
    params,
    respond: (
      ok: boolean,
      payload?: unknown,
      error?: { message?: string; details?: { reason?: string; what?: string } },
    ) => responses.push({ ok, payload, error }),
    client: { connect: { client: { displayName: "Operator" } } },
    context: {},
  } as never);
  return responses[0];
}

describe("permission.request.*", () => {
  beforeEach(() => {
    resetPermissionRequestsForTests();
    apply.mockClear();
    configurePermissionRequests({
      describeAgent: async (id) => ({ id, name: id === "main" ? "Nova" : "Helper", sandboxed: false }),
      apply,
      appendPassive: async () => {},
      deliverTurn: async () => {},
    });
  });

  afterEach(() => resetPermissionRequestsForTests());

  async function raise() {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "mode", mode: "everything" },
      reason: "r",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }
    return raised.record;
  }

  it("lists what is waiting", async () => {
    const record = await raise();

    const listed = await call("permission.request.list", {});

    expect(listed?.ok).toBe(true);
    const payload = (listed?.payload ?? {}) as { requests?: Array<{ id: string }> };
    expect(payload.requests?.map((r) => r.id)).toEqual([record.id]);
  });

  it("applies an approval and names who answered", async () => {
    const record = await raise();

    const resolved = await call("permission.request.resolve", { id: record.id, decision: "approve" });

    expect(resolved?.ok).toBe(true);
    expect(apply).toHaveBeenCalledTimes(1);
    const payload = (resolved?.payload ?? {}) as { request?: { status: string; resolvedBy: string } };
    expect(payload.request).toMatchObject({
      status: "approved",
      resolvedBy: "Operator",
    });
  });

  it("refuses a bad answer and an unknown request, saying why", async () => {
    const record = await raise();

    expect((await call("permission.request.resolve", { id: record.id, decision: "maybe" }))?.ok).toBe(false);
    const unknown = await call("permission.request.resolve", { id: "nope", decision: "approve" });
    expect(unknown?.ok).toBe(false);
    expect(unknown?.error?.message).toContain("Nothing was changed");
    expect(apply).not.toHaveBeenCalled();
  });

  // A-1201: the page tells a stale refusal from any other by its reason, not its words.
  it("marks a refusal whose card no longer holds, and only that one", async () => {
    const record = await raise();
    apply.mockRejectedValueOnce(
      new PermissionRequestStaleError("Nothing was changed: billing changed. Ask again.", "billing"),
    );
    const stale = await call("permission.request.resolve", { id: record.id, decision: "approve" });
    expect(stale?.ok).toBe(false);
    expect(stale?.error?.details).toEqual({ reason: "terms_changed", what: "billing" });

    apply.mockRejectedValueOnce(new Error("Helper has a custom tool policy."));
    const other = await call("permission.request.resolve", { id: record.id, decision: "approve" });
    expect(other?.ok).toBe(false);
    expect(other?.error?.details).toBeUndefined();
  });

  it("is the operator's alone", () => {
    expect(isAdminOnlyMethod("permission.request.resolve")).toBe(true);
    expect(isAdminOnlyMethod("permission.request.list")).toBe(true);
  });
});
