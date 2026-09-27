/**
 * A Once, Always or No pressed in the operator's Telegram chat answers the
 * approval through the same dispatch and the same handler as the web card.
 *
 * mai, v0.3.267 (2026-09-27): the buttons showed, and every press was dropped
 * with `unknown method: exec.approval.resolve`. The press was dispatched
 * in-process against the core method map, and `exec.approval.resolve` is not a
 * core method: the gateway builds it per approval manager and hands it to
 * WebSocket connections as an extra handler. The question stayed open, the
 * agent retried, and the operator was asked again.
 *
 * Nothing here is mocked between the press and the handler: the real approval
 * manager, the real `exec.approval.*` handlers, the real `handleGatewayRequest`
 * with its scope check.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing, answerExecApprovalChoice, configureExecApprovalChat } from "../infra/exec-approval-chat.js";
import { ExecApprovalManager } from "./exec-approval-manager.js";
import { createExecApprovalHandlers } from "./server-methods/exec-approval.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { resolveExecApprovalAsChatButton, setFallbackGatewayContext } from "./server-plugins.js";

const OWNER = "5550001";

function gateway(options: { clientsConnected?: boolean } = {}) {
  const manager = new ExecApprovalManager();
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async () => ({ ok: true })) as never,
  });
  const broadcast = vi.fn();
  const context = {
    broadcast,
    // The web UI open, or (for the tap case) nobody but the chat to answer.
    hasExecApprovalClients: () => options.clientsConnected === true,
    logGateway: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as GatewayRequestContext;
  // What the plugin runtime and the old press path dispatched against.
  setFallbackGatewayContext(context);
  return { manager, handlers, broadcast, context };
}

async function openApproval(gw: ReturnType<typeof gateway>, extra: Record<string, unknown> = {}) {
  const responses: Array<{ decision?: string | null }> = [];
  const requested = gw.handlers["exec.approval.request"]({
    req: { type: "req", id: "r1", method: "exec.approval.request" },
    params: {
      command: "rsync -a src/ backup/",
      host: "gateway",
      sessionKey: `agent:main:telegram:direct:${OWNER}`,
      agentId: "main",
      cwd: "/work",
      timeoutMs: 5_000,
      programs: ["rsync"],
      turnSourceChannel: "telegram",
      turnSourceTo: OWNER,
      turnSourceAccountId: "default",
      turnSourceOwner: true,
      ...extra,
    },
    respond: (_ok: boolean, payload?: { decision?: string | null }) => responses.push(payload ?? {}),
    context: gw.context,
    client: { connId: "agent-conn", connect: { client: { id: "gateway-client" } } },
    isWebchatConnect: () => false,
  } as never) as Promise<void>;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { id: gw.manager.listPending()[0]?.id ?? "", requested, responses };
}

afterEach(() => {
  __testing.reset();
});

describe("an approval button pressed in a channel chat", () => {
  it("reaches exec.approval.resolve through the same dispatch as the web UI, with its broadcast", async () => {
    const gw = gateway({ clientsConnected: true });
    const { id, requested, responses } = await openApproval(gw);
    expect(id).not.toBe("");

    await expect(
      resolveExecApprovalAsChatButton({
        approvalId: id,
        decision: "allow-once",
        resolvedBy: "telegram",
        context: gw.context,
        extraHandlers: gw.handlers,
      }),
    ).resolves.toBeUndefined();
    await requested;

    expect(gw.manager.listPending()).toEqual([]);
    expect(responses.at(-1)?.decision).toBe("allow-once");
    expect(gw.broadcast).toHaveBeenCalledWith(
      "exec.approval.resolved",
      expect.objectContaining({ id, decision: "allow-once", resolvedBy: "telegram" }),
      expect.anything(),
    );
  });

  it("keeps the handler's own rules: an Always that would not be kept is refused and the question stays open", async () => {
    const gw = gateway({ clientsConnected: true });
    const { id, requested } = await openApproval(gw, { alwaysAllowPersists: false });

    await expect(
      resolveExecApprovalAsChatButton({
        approvalId: id,
        decision: "allow-always",
        resolvedBy: "telegram",
        context: gw.context,
        extraHandlers: gw.handlers,
      }),
    ).rejects.toThrow(/Always/);
    expect(gw.manager.listPending().map((record) => record.id)).toEqual([id]);

    await resolveExecApprovalAsChatButton({
      approvalId: id,
      decision: "deny",
      resolvedBy: "telegram",
      context: gw.context,
      extraHandlers: gw.handlers,
    });
    await requested;
  });

  it("from the operator's tap to a settled message, as the gateway wires it", async () => {
    const gw = gateway();
    const warn = vi.fn();
    const editMessage = vi.fn(async () => true);
    configureExecApprovalChat({
      getConfig: () => ({}) as never,
      channelHasButtons: () => true,
      deliver: async () => [{ conversationId: OWNER, messageId: "701" }],
      editMessage,
      resolve: (params) =>
        resolveExecApprovalAsChatButton({ ...params, context: gw.context, extraHandlers: gw.handlers }),
      isOperatorSender: ({ senderId }) => senderId === OWNER,
      warn,
    });
    const { id, requested, responses } = await openApproval(gw);
    await new Promise((resolve) => setImmediate(resolve));

    const claimed = await answerExecApprovalChoice({
      content: `exa:allow-once:${id}`,
      channel: "telegram",
      accountId: "default",
      senderId: OWNER,
      isGroup: false,
    });
    await requested;
    await new Promise((resolve) => setImmediate(resolve));

    expect(claimed).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(responses.at(-1)?.decision).toBe("allow-once");
    expect(editMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "701", text: expect.stringMatching(/✅$/) }),
    );
  });
});
