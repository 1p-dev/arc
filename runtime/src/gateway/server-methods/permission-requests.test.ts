/**
 * The operator's side of a permission request (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9): the card's Approve and Deny, and the
 * list of what is waiting. Both are admin-scoped; no agent tool reaches them.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE } from "../../infra/exec-approval-reply.js";
import {
  configurePermissionRequests,
  getPermissionRequest,
  PermissionRequestStaleError,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  withdrawPermissionRequest,
} from "../../permission-requests/registry.js";
import { isAdminOnlyMethod } from "../method-scopes.js";
import { createPermissionRequestHandlers } from "./permission-requests.js";

const apply = vi.fn(async () => {});

const OPERATOR_CLIENT = { connect: { role: "operator", client: { displayName: "Operator" } } };
const APP_CLIENT = {
  connect: { role: "operator", client: { id: "some-app", displayName: "Some App" } },
  internal: {
    app: {
      source: "arc",
      name: "some-app",
      title: "Some App",
      mintedByOwner: true,
    },
  },
};

async function call(
  method: string,
  params: Record<string, unknown>,
  client: Record<string, unknown> = OPERATOR_CLIENT,
) {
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
    client,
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

  it.each([
    [
      "account-place",
      {
        kind: "account-place",
        routingKind: "judgement",
        profileId: "openai:default",
        provider: "openai",
        label: "OpenAI",
      },
    ],
    [
      "account-place (is it on a plan, and does Chat end the trial)",
      {
        kind: "account-place",
        routingKind: "chat",
        routingKinds: ["chat"],
        profileId: "cloud-ollama:default",
        provider: "cloud-ollama",
        label: "Ollama Cloud",
        phrase: "in_your_plan",
        endsTrial: true,
        planQuestion: { on: "in_your_plan", off: "pay_per_use", onKinds: ["chat"], offKinds: ["chat"] },
      },
    ],
    [
      "model-default (a harness's account order)",
      {
        kind: "model-default",
        setting: "harness-order",
        provider: "anthropic",
        model: "anthropic",
        label: "Work key",
        harness: "claude",
        harnessLabel: "Claude Code",
        accounts: [
          { profileId: "anthropic:key", label: "Work key", phrase: "pay_per_use" },
          { profileId: "anthropic:max", label: "Max", phrase: "in_your_plan" },
        ],
        before: ["anthropic:max", "anthropic:key"],
      },
    ],
    [
      "account-billing",
      {
        kind: "account-billing",
        profileId: "cliproxy:router",
        provider: "cliproxy",
        label: "Router",
        mode: "flat_rate",
        before: "pay_per_use",
        digest: "a".repeat(64),
      },
    ],
    [
      "model-allow",
      {
        kind: "model-allow",
        routingKind: "judgement",
        provider: "openai",
        rowKey: "openai/gpt-5",
        label: "GPT-5",
      },
    ],
    [
      "model-default",
      {
        kind: "model-default",
        setting: "image-generation",
        provider: "openai",
        model: "gpt-image-1",
        label: "GPT Image 1",
      },
    ],
    [
      "model-pin",
      {
        kind: "model-pin",
        provider: "openai",
        model: "gpt-5",
        label: "GPT-5",
      },
    ],
    [
      "harness-pool",
      {
        kind: "harness-pool",
        harness: "claude",
        harnessLabel: "Claude Code",
        profileId: "anthropic:default",
        provider: "anthropic",
        label: "Anthropic",
        phrase: "pay_per_use",
      },
    ],
    [
      "harness-binding",
      {
        kind: "harness-binding",
        harness: "claude",
        harnessLabel: "Claude Code",
        poolId: "team-pool",
        poolName: "Team Pool",
      },
    ],
    [
      "pool-assign",
      {
        kind: "pool-assign",
        poolId: "team-pool",
        poolName: "Team Pool",
        payerSummary: "Team account",
        targetKind: "agent",
        targetId: "main",
        coversChildren: false,
      },
    ],
    [
      "memory (place)",
      {
        kind: "memory",
        action: "place",
        account: "fold:1",
        label: "Fold Cloud",
        phrase: "pay_per_use",
        uses: "Searched in connected projects.",
        sends: "Queries and saved notes.",
      },
    ],
    [
      "memory (member)",
      {
        kind: "memory",
        action: "member",
        account: "fold:1",
        space: "space-1",
        spaceLabel: "Team Notes",
        target: { team: "engineering" },
        who: "the team engineering",
        level: "edit",
        pays: "Your organisation owns the space, so it pays for what they do in it.",
      },
    ],
    [
      "memory (copy)",
      {
        kind: "memory",
        action: "copy",
        account: "fold:1",
        space: "team-notes",
        spaceLabel: "Team Notes",
        to: "Fold",
        files: 12,
        bytes: 4096,
        sends: "The files leave this instance for Fold.",
        projects: ["project-1"],
        everyProject: false,
      },
    ],
  ] as const)(
    "refuses app approval on %s cards while accepting app deny and direct operator approval",
    async (_name, change) => {
      const raised = await raisePermissionRequest({ requesterId: "main", change, reason: "r" });
      if (!raised.ok) {
        throw new Error(raised.reason);
      }

      const appApprove = await call(
        "permission.request.resolve",
        { id: raised.record.id, decision: "approve" },
        APP_CLIENT,
      );
      expect(appApprove?.ok).toBe(false);
      expect(appApprove?.error?.message).toBe(EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE);
      expect(apply).not.toHaveBeenCalled();
      expect(getPermissionRequest(raised.record.id)?.status).toBe("pending");

      const operatorApprove = await call(
        "permission.request.resolve",
        { id: raised.record.id, decision: "approve" },
        OPERATOR_CLIENT,
      );
      expect(operatorApprove?.ok).toBe(true);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(getPermissionRequest(raised.record.id)?.status).toBe("approved");

      const second = await raisePermissionRequest({ requesterId: "main", change, reason: "r2" });
      if (!second.ok) {
        throw new Error(second.reason);
      }
      const appDeny = await call("permission.request.resolve", { id: second.record.id, decision: "deny" }, APP_CLIENT);
      expect(appDeny?.ok).toBe(true);
      expect(getPermissionRequest(second.record.id)?.status).toBe("denied");
    },
  );

  it("allows an app to approve ordinary permission requests", async () => {
    const record = await raise();
    const resolved = await call("permission.request.resolve", { id: record.id, decision: "approve" }, APP_CLIENT);
    expect(resolved?.ok).toBe(true);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("filters withdrawn requests through permission.request.list", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "mode", mode: "everything" },
      reason: "r",
      sessionKey: "agent:main:main",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }
    await withdrawPermissionRequest({ id: raised.record.id, requesterId: "main", sessionKey: "agent:main:main" });

    const pending = await call("permission.request.list", { status: "pending" });
    expect(((pending?.payload ?? {}) as { requests?: Array<{ id: string }> }).requests).toEqual([]);

    const withdrawn = await call("permission.request.list", { status: "withdrawn" });
    expect(((withdrawn?.payload ?? {}) as { requests?: Array<{ id: string }> }).requests?.map((r) => r.id)).toEqual([
      raised.record.id,
    ]);
  });
});
