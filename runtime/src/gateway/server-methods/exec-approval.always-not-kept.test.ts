/**
 * An Always that would not be kept is refused, not quietly run once
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 4). The card
 * never offers it for a recursive forced delete, but `/approve <id> always`
 * and a stale button could still send it, and the command then ran once while
 * the reply said "Always".
 */

import { describe, expect, it } from "vitest";
import { EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE } from "../../infra/exec-approval-reply.js";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

async function openApproval(request: Record<string, unknown>) {
  const manager = new ExecApprovalManager();
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async () => ({ ok: true })) as never,
  });
  const context = {
    broadcast: () => {},
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };
  const requested = handlers["exec.approval.request"]({
    params: {
      command: "rm -rf build/",
      host: "gateway",
      sessionKey: "agent:main:main",
      agentId: "main",
      cwd: "/work",
      twoPhase: true,
      timeoutMs: 5_000,
      ...request,
    },
    respond: () => {},
    context,
    client,
  } as never) as Promise<void>;
  await new Promise((resolve) => setTimeout(resolve, 0));
  const id = manager.listPending()[0]?.id ?? "";
  const resolve = async (decision: string) => {
    const responses: Array<{ ok: boolean; error?: { message?: string } }> = [];
    await (handlers["exec.approval.resolve"]({
      params: { id, decision },
      respond: (ok: boolean, _payload: unknown, error?: { message?: string }) => responses.push({ ok, error }),
      context,
      client,
    } as never) as Promise<void>);
    return responses[0];
  };
  return { manager, id, resolve, requested };
}

describe("an Always that would not be kept", () => {
  it("is refused where the gate keeps nothing, and the card stays open for Once or No", async () => {
    const { manager, id, resolve, requested } = await openApproval({
      command: "python3 -c 1",
      alwaysAllowPersists: false,
    });

    const always = await resolve("allow-always");

    expect(always?.ok).toBe(false);
    expect(always?.error?.message).toBe(EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE);
    expect(manager.listPending().map((record) => record.id)).toEqual([id]);

    const once = await resolve("allow-once");
    expect(once?.ok).toBe(true);
    await requested;
  });

  it("is refused wherever the gate said it would keep nothing, and No still answers", async () => {
    const { resolve, requested } = await openApproval({ command: "python3 -c 1", alwaysAllowPersists: false });

    expect((await resolve("allow-always"))?.ok).toBe(false);
    expect((await resolve("deny"))?.ok).toBe(true);
    await requested;
  });

  // Operator ruling 2026-10-20: the card a confirmed rm -rf raises offers
  // Always like any other command, and takes it.
  it("is taken for a recursive forced delete the agent confirmed, where it would be kept", async () => {
    const { resolve, requested } = await openApproval({
      command: "rm -rf build",
      alwaysAllowPersists: true,
      recursiveForceDelete: true,
    });

    expect((await resolve("allow-always"))?.ok).toBe(true);
    await requested;
  });

  it("is taken as it was where it would be kept", async () => {
    const { resolve, requested } = await openApproval({ command: "rsync -a a b", alwaysAllowPersists: true });

    expect((await resolve("allow-always"))?.ok).toBe(true);
    await requested;
  });
});
