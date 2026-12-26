/**
 * Operator-only take-on cards require direct operator approval in Arc while accepting app denials.
 */

import { describe, expect, it, vi } from "vitest";
import { EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE } from "../../infra/exec-approval-reply.js";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE } from "../method-scopes.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

describe("operatorOnly take-on cards", () => {
  it("accepts direct operator approval with admin scope on an operatorOnly take-on card", async () => {
    const manager = new ExecApprovalManager();
    const handlers = createExecApprovalHandlers(manager, { appendSystemEntry: (async () => ({ ok: true })) as never });
    const record = manager.create(
      { command: "Turn on account?", openCommand: true, operatorOnly: true },
      5_000,
      "card-op",
    );
    const answered = manager.register(record, 5_000);
    const respond = vi.fn();
    await (handlers["exec.approval.resolve"]({
      params: { id: "card-op", decision: "allow-once" },
      respond,
      context: { broadcast: () => {}, logGateway: { warn: () => {}, error: () => {} } },
      client: {
        connId: "op",
        connect: {
          role: "operator",
          scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
          client: { id: "webchat-ui" },
        },
      },
    } as never) as Promise<void>);
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(await answered).toBe("allow-once");
  });

  it("refuses an app's yes with the refusal sentence while still accepting its no", async () => {
    const manager = new ExecApprovalManager();
    const handlers = createExecApprovalHandlers(manager, { appendSystemEntry: (async () => ({ ok: true })) as never });
    const record = manager.create(
      { command: "Turn on account?", openCommand: true, operatorOnly: true },
      5_000,
      "card-app",
    );
    const answered = manager.register(record, 5_000);
    const appClient = {
      connId: "app",
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
        client: { id: "some-app" },
      },
      internal: { app: { source: "arc", name: "some-app", mintedByOwner: true } },
    };

    const approveRespond = vi.fn();
    await (handlers["exec.approval.resolve"]({
      params: { id: "card-app", decision: "allow-once" },
      respond: approveRespond,
      context: { broadcast: () => {}, logGateway: { warn: () => {}, error: () => {} } },
      client: appClient,
    } as never) as Promise<void>);
    expect(approveRespond.mock.calls[0]?.[0]).toBe(false);
    expect((approveRespond.mock.calls[0]?.[2] as { message?: string } | undefined)?.message).toBe(
      EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE,
    );

    const denyRespond = vi.fn();
    await (handlers["exec.approval.resolve"]({
      params: { id: "card-app", decision: "deny" },
      respond: denyRespond,
      context: { broadcast: () => {}, logGateway: { warn: () => {}, error: () => {} } },
      client: appClient,
    } as never) as Promise<void>);
    expect(denyRespond.mock.calls[0]?.[0]).toBe(true);
    expect(await answered).toBe("deny");
  });
});
