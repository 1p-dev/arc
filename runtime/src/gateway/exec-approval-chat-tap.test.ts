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
import { sendExecApprovalFollowup } from "../agents/bash-tools.exec-approval-followup.js";
import { type DeliverSessionInputParams, toInputSystemEntry } from "../agents/session-input/types.js";
import { resolveChannelTypingPulse } from "../channels/typing-pulse.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { createInternalHookEvent, triggerInternalHook } from "../hooks/internal-hooks.js";
import { emitAgentEvent, registerAgentRunContext, resetAgentRunContextForTest } from "../infra/agent-events.js";
import {
  EXEC_APPROVAL_CHAT_TYPING_CAP_MS,
  expectExecApprovalFollowupTurn,
} from "../infra/exec-approval-chat-typing.js";
import { __testing, answerExecApprovalChoice, configureExecApprovalChat } from "../infra/exec-approval-chat.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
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
  // Not a timer: the typing tests below run under fake ones.
  await new Promise((resolve) => setImmediate(resolve));
  return { id: gw.manager.listPending()[0]?.id ?? "", requested, responses };
}

afterEach(() => {
  __testing.reset();
  clearGatewaySessionInputRuntime();
  resetAgentRunContextForTest();
  vi.useRealTimers();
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

/**
 * Typing after an accepted Once or Always (infra/exec-approval-chat-typing.ts).
 *
 * mai, 2026-09-28: the buttons answered, the command ran once, and the chat
 * showed nothing until the result arrived. An inbound message shows the bot
 * typing while its turn works; an approved command must too.
 *
 * The press goes through the same real path as above. The only fake is the
 * channel's typing call, behind the gateway's own pulse resolution; the
 * follow-up turn is raised by the real follow-up sender, and its run speaks
 * on the real agent-event and message-hook buses.
 */
describe("typing after an accepted press", () => {
  const SESSION = `agent:main:telegram:direct:${OWNER}`;
  const TELEGRAM_PULSE_MS = 3_000;

  function typingChat(gw: ReturnType<typeof gateway>) {
    const telegramTyping = vi.fn(async (_to: string, _opts: { accountId?: string; messageThreadId?: number }) => ({
      ok: true as const,
    }));
    const deliver = vi.fn(async (_params: { text: string }) => [{ conversationId: OWNER, messageId: "701" }]);
    configureExecApprovalChat({
      getConfig: () => ({}) as never,
      channelHasButtons: () => true,
      deliver,
      editMessage: async () => true,
      resolve: (params) =>
        resolveExecApprovalAsChatButton({ ...params, context: gw.context, extraHandlers: gw.handlers }),
      isOperatorSender: ({ senderId }) => senderId === OWNER,
      // As the gateway wires it, with the channel runtime's typing call faked.
      typingPulse: (target) =>
        resolveChannelTypingPulse({
          ...target,
          runtime: {
            telegram: { typing: { pulse: telegramTyping } },
            discord: { typing: { pulse: vi.fn(async () => ({ ok: true })) } },
          },
          cfg: {} as PlayerOneConfig,
        }),
      warn: vi.fn(),
    });
    return { telegramTyping, deliver };
  }

  /** An approval the gateway exec host raised on its pending path. */
  async function openPendingApproval(gw: ReturnType<typeof gateway>) {
    const opened = await openApproval(gw);
    expectExecApprovalFollowupTurn({ approvalId: opened.id, sessionKey: SESSION, expiresAtMs: Date.now() + 60_000 });
    return opened;
  }

  async function press(id: string, decision: "allow-once" | "allow-always" | "deny") {
    return await answerExecApprovalChoice({
      content: `exa:${decision}:${id}`,
      channel: "telegram",
      accountId: "default",
      senderId: OWNER,
      conversationId: OWNER,
      isGroup: false,
    });
  }

  /**
   * The follow-up turn as production starts it: the real follow-up sender
   * queues its input, and the gateway runs it with that input as the run's
   * system entry (session-input/gateway.ts, then server-methods/agent.ts).
   */
  async function startFollowupTurn(id: string, runId: string) {
    let delivered = undefined as DeliverSessionInputParams | undefined;
    setGatewaySessionInputRuntime({
      ensureTarget: async () => {
        throw new Error("not used");
      },
      deliveryStatus: async () => ({ status: "missing" }),
      cancel: async () => {
        throw new Error("not used");
      },
      deliver: async (params) => {
        delivered = params;
        return { deliveryId: "delivery-1", status: "queued" };
      },
    });
    await sendExecApprovalFollowup({
      approvalId: id,
      command: "rsync -a src/ backup/",
      host: "gateway",
      sessionKey: SESSION,
      turnSourceChannel: "telegram",
      turnSourceTo: OWNER,
      turnSourceAccountId: "default",
      result: { status: "completed", exitCode: 0, grant: { decision: "allow-once" } },
    });
    const input = delivered?.input;
    if (!delivered || input?.kind !== "system") {
      throw new Error("the follow-up was not queued as a system input");
    }
    registerAgentRunContext(runId, {
      sessionKey: SESSION,
      inputSystemEntry: toInputSystemEntry(input, delivered.idempotencyKey),
    });
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
  }

  async function replySent(sessionKey: string) {
    await triggerInternalHook(
      createInternalHookEvent("message", "sent", sessionKey, {
        to: OWNER,
        content: "",
        success: true,
        channelId: "telegram",
        accountId: "default",
        conversationId: OWNER,
      }),
    );
  }

  /** Pulses sent over the next `ms`. */
  async function pulsesOver(telegramTyping: ReturnType<typeof typingChat>["telegramTyping"], ms: number) {
    const before = telegramTyping.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ms);
    return telegramTyping.mock.calls.length - before;
  }

  function useFakeTimers() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  }

  it.each(["allow-once", "allow-always"] as const)(
    "%s pressed in the chat starts the channel's typing there, and keeps it up",
    async (decision) => {
      useFakeTimers();
      const gw = gateway();
      const { telegramTyping } = typingChat(gw);
      const { id, requested, responses } = await openPendingApproval(gw);

      expect(await press(id, decision)).toBe(true);
      await requested;

      expect(responses.at(-1)?.decision).toBe(decision);
      expect(telegramTyping).toHaveBeenCalledTimes(1);
      expect(telegramTyping).toHaveBeenCalledWith(OWNER, expect.objectContaining({ accountId: "default" }));
      // Telegram shows a pulse for five seconds; the keepalive renews it.
      expect(await pulsesOver(telegramTyping, 3 * TELEGRAM_PULSE_MS)).toBe(3);
    },
  );

  it("stops when the follow-up turn ends, and not before", async () => {
    useFakeTimers();
    const gw = gateway();
    const { telegramTyping } = typingChat(gw);
    const { id, requested } = await openPendingApproval(gw);
    await press(id, "allow-once");
    await requested;

    // The command runs: typing goes on. A turn that is not the follow-up ends.
    emitAgentEvent({ runId: "earlier-turn", sessionKey: SESSION, stream: "lifecycle", data: { phase: "end" } });
    expect(await pulsesOver(telegramTyping, 3 * TELEGRAM_PULSE_MS)).toBe(3);

    await startFollowupTurn(id, "followup-run");
    // An attempt that failed over to another model is not the end.
    emitAgentEvent({
      runId: "followup-run",
      stream: "lifecycle",
      data: { phase: "error", fallbackPending: true },
    });
    expect(await pulsesOver(telegramTyping, 3 * TELEGRAM_PULSE_MS)).toBe(3);

    emitAgentEvent({ runId: "followup-run", stream: "lifecycle", data: { phase: "end" } });
    expect(await pulsesOver(telegramTyping, 30_000)).toBe(0);
  });

  it("stops when the follow-up turn fails or is aborted", async () => {
    useFakeTimers();
    const gw = gateway();
    const { telegramTyping } = typingChat(gw);
    const { id, requested } = await openPendingApproval(gw);
    await press(id, "allow-once");
    await requested;
    await startFollowupTurn(id, "followup-run");

    emitAgentEvent({ runId: "followup-run", stream: "lifecycle", data: { phase: "error", error: "aborted" } });
    expect(await pulsesOver(telegramTyping, 30_000)).toBe(0);
  });

  it("stops when the follow-up turn sends its reply to the chat, and not for a message sent before it", async () => {
    useFakeTimers();
    const gw = gateway();
    const { telegramTyping } = typingChat(gw);
    const { id, requested } = await openPendingApproval(gw);
    await press(id, "allow-once");
    await requested;

    // The turn that asked says it is waiting, after the press: typing goes on.
    await replySent(SESSION);
    expect(await pulsesOver(telegramTyping, 3 * TELEGRAM_PULSE_MS)).toBe(3);

    await startFollowupTurn(id, "followup-run");
    await replySent(SESSION);
    expect(await pulsesOver(telegramTyping, 30_000)).toBe(0);
  });

  it("stops at the cap when nothing else ends it", async () => {
    useFakeTimers();
    const gw = gateway();
    const { telegramTyping } = typingChat(gw);
    const { id, requested } = await openPendingApproval(gw);
    await press(id, "allow-once");
    await requested;
    // The follow-up turn starts and never ends.
    await startFollowupTurn(id, "followup-run");

    expect(await pulsesOver(telegramTyping, EXEC_APPROVAL_CHAT_TYPING_CAP_MS - TELEGRAM_PULSE_MS)).toBeGreaterThan(90);
    await vi.advanceTimersByTimeAsync(TELEGRAM_PULSE_MS);
    expect(await pulsesOver(telegramTyping, 60_000)).toBe(0);
  });

  it("No starts no typing", async () => {
    useFakeTimers();
    const gw = gateway();
    const { telegramTyping } = typingChat(gw);
    const { id, requested, responses } = await openPendingApproval(gw);

    await press(id, "deny");
    await requested;

    expect(responses.at(-1)?.decision).toBe("deny");
    expect(await pulsesOver(telegramTyping, 30_000)).toBe(0);
    expect(telegramTyping).not.toHaveBeenCalled();
  });

  it("a stale press starts no typing: it is answered with the expired mark instead", async () => {
    useFakeTimers();
    const gw = gateway();
    const { telegramTyping, deliver } = typingChat(gw);
    const { id, requested, responses } = await openPendingApproval(gw);
    // Nobody answers in time (the card's window is five seconds here).
    await vi.advanceTimersByTimeAsync(6_000);
    await requested;
    expect(responses.at(-1)?.decision ?? null).toBeNull();

    // Pressed after it expired.
    await press(id, "allow-once");

    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ text: "⌛" }));
    expect(await pulsesOver(telegramTyping, 30_000)).toBe(0);
    expect(telegramTyping).not.toHaveBeenCalled();
  });

  it("an approval whose answer a tool call waits for inline starts no typing: its own turn shows it", async () => {
    useFakeTimers();
    const gw = gateway();
    const { telegramTyping } = typingChat(gw);
    // Raised without a follow-up turn to report it.
    const { id, requested, responses } = await openApproval(gw);

    await press(id, "allow-once");
    await requested;

    expect(responses.at(-1)?.decision).toBe("allow-once");
    expect(await pulsesOver(telegramTyping, 30_000)).toBe(0);
  });
});
