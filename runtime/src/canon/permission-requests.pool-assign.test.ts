import { describe, expect, it, vi } from "vitest";
import { applyPoolAssignRequest } from "../agents/routing/pool-assign-request.js";
import type { AccountPool } from "../agents/routing/pools-store.js";
import { PermissionRequestStaleError } from "../permission-requests/registry.js";
import {
  describePermissionChangeAsked,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  PERMISSION_REQUEST_KINDS,
} from "./permission-requests.js";

describe("pool-assign permission request (cross-payer confirm card)", () => {
  const validRaw = {
    kind: "pool-assign",
    poolId: "client-x",
    poolName: "Client X",
    payerSummary: "Client X (client-x)",
    targetKind: "session",
    targetId: "agent:main:aa:chat-1",
    coversChildren: true,
    projectId: "proj-studio",
    projectName: "Studio",
  };

  it("is registered in PERMISSION_REQUEST_KINDS and validates cleanly", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("pool-assign");
    const norm = normalizePermissionRequestChange(validRaw);
    expect(norm.ok).toBe(true);
    if (!norm.ok) {
      return;
    }
    expect(norm.change).toEqual(validRaw);
    const asked = describePermissionChangeAsked(norm.change);
    expect(asked).toContain("Client X");
    expect(asked).toContain("paid by Client X (client-x)");
    expect(asked).toContain("project Studio's allowed pools");
    expect(asked).toContain("this task and its children");

    const approved = describePermissionRequestOutcome(
      { requester: "Main", target: "Main", self: true },
      norm.change,
      "approved",
    );
    expect(approved).toContain("Client X");
    expect(approved).toContain("this task and its children");
  });

  it("rejects malformed poolId, missing payerSummary, or non-boolean coversChildren", () => {
    expect(normalizePermissionRequestChange({ ...validRaw, poolId: "BAD SPACE" }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...validRaw, payerSummary: "" }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...validRaw, coversChildren: "yes" }).ok).toBe(false);
  });

  it("applies approved assignment and fails stale if pool was deleted or renamed", async () => {
    const writeSessionPool = vi.fn(async () => {});
    const writeAgentPool = vi.fn();
    const livePool: AccountPool = {
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    };

    const norm = normalizePermissionRequestChange(validRaw);
    if (!norm.ok || norm.change.kind !== "pool-assign") {
      throw new Error("expected valid pool-assign");
    }

    await applyPoolAssignRequest(norm.change, {
      readPool: () => livePool,
      writeSessionPool,
      writeAgentPool,
    });
    expect(writeSessionPool).toHaveBeenCalledWith("agent:main:aa:chat-1", "client-x", true);
    expect(writeAgentPool).not.toHaveBeenCalled();

    // coversChildren: false ("this chat/task only") is persisted onto the session entry (P1-4).
    await applyPoolAssignRequest(
      { ...norm.change, coversChildren: false },
      { readPool: () => livePool, writeSessionPool, writeAgentPool },
    );
    expect(writeSessionPool).toHaveBeenLastCalledWith("agent:main:aa:chat-1", "client-x", false);

    // Deleted pool -> stale error, nothing written.
    await expect(
      applyPoolAssignRequest(norm.change, {
        readPool: () => undefined,
        writeSessionPool,
        writeAgentPool,
      }),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);

    // Renamed pool -> stale error, nothing written.
    await expect(
      applyPoolAssignRequest(norm.change, {
        readPool: () => ({ ...livePool, name: "Different Company" }),
        writeSessionPool,
        writeAgentPool,
      }),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);
  });
});
