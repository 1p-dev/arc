/**
 * An approval raised by the operator's own turn on a channel with buttons is
 * asked in that chat (infra/exec-approval-chat.ts), by default. That chat is a
 * route to an answer, so the request waits for it even with no approval client
 * connected (the web UI closed, the operator on their phone), and however it is
 * answered, the chat's message is settled.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing, answerExecApprovalChoice, configureExecApprovalChat } from "../../infra/exec-approval-chat.js";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

const OWNER = "5550001";

function installChatHost() {
  const host = {
    getConfig: () => ({}) as never,
    channelHasButtons: () => true,
    deliver: vi.fn(async () => [{ conversationId: OWNER, messageId: "701" }]),
    editMessage: vi.fn(async () => true),
    resolve: vi.fn(
      async (_params: { approvalId: string; decision: "allow-once" | "allow-always" | "deny"; resolvedBy: string }) =>
        undefined,
    ),
    isOperatorSender: () => true,
    warn: vi.fn(),
  };
  configureExecApprovalChat(host);
  return host;
}

async function openApproval(params: Record<string, unknown>) {
  const manager = new ExecApprovalManager();
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async () => ({ ok: true })) as never,
  });
  const context = {
    broadcast: () => {},
    // Nobody has the web UI open.
    hasExecApprovalClients: () => false,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };
  const responses: Array<{ ok: boolean; payload?: { decision?: string | null } }> = [];
  const requested = handlers["exec.approval.request"]({
    params: {
      command: "rsync -a src/ backup/",
      host: "gateway",
      sessionKey: "agent:main:telegram:direct:5550001",
      agentId: "main",
      cwd: "/work",
      timeoutMs: 5_000,
      programs: ["rsync"],
      turnSourceChannel: "telegram",
      turnSourceTo: OWNER,
      turnSourceAccountId: "default",
      ...params,
    },
    respond: (ok: boolean, payload?: { decision?: string | null }) => responses.push({ ok, payload }),
    context,
    client,
  } as never) as Promise<void>;
  await new Promise((resolve) => setTimeout(resolve, 0));
  const id = manager.listPending()[0]?.id ?? "";
  const resolve = async (decision: string) =>
    await (handlers["exec.approval.resolve"]({
      params: { id, decision },
      respond: () => {},
      context,
      client,
    } as never) as Promise<void>);
  return { manager, id, resolve, requested, responses };
}

afterEach(() => {
  __testing.reset();
});

describe("an approval from the operator's own chat", () => {
  it("waits for that chat's answer with no approval client connected; a press answers it and settles the message", async () => {
    const host = installChatHost();
    const { manager, id, resolve, requested, responses } = await openApproval({ turnSourceOwner: true });

    expect(id).not.toBe("");
    expect(manager.listPending().map((record) => record.id)).toEqual([id]);
    expect(host.deliver).toHaveBeenCalledTimes(1);

    // The button's value comes back as the operator's inbound, and is answered
    // through the same handler the web card uses.
    host.resolve.mockImplementation(async ({ decision }) => {
      await resolve(decision);
    });
    await new Promise((done) => setImmediate(done));
    expect(
      await answerExecApprovalChoice({
        content: `exa:allow-once:${id}`,
        channel: "telegram",
        accountId: "default",
        senderId: OWNER,
        isGroup: false,
      }),
    ).toBe(true);
    await requested;
    await new Promise((done) => setImmediate(done));

    expect(responses.at(-1)?.payload?.decision).toBe("allow-once");
    expect(host.editMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "701", text: expect.stringMatching(/✅$/) }),
    );
  });

  it("is not a route for someone else's turn: with nobody to ask, it ends at once", async () => {
    const host = installChatHost();
    const { manager, requested, responses } = await openApproval({});
    await requested;

    expect(host.deliver).not.toHaveBeenCalled();
    expect(manager.listPending()).toEqual([]);
    expect(responses.at(-1)?.payload?.decision).toBeNull();
  });
});
