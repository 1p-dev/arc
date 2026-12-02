import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getOperatorRequest,
  listOperatorRequests,
  operatorTargetAddress,
  respondToOperatorRequest,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../../channels/operator/registry.js";
import { writeMigratedOperatorRouting } from "../../../channels/operator/store.js";
import { addChannel, createContact, DEFAULT_CONTACTS_WORKSPACE_ID } from "../../../flowdown/runtime/contacts.js";
import { getInternalBus } from "../../../flowdown/runtime/event-bus.js";
import {
  findDueTimeouts,
  getAskByCorrelationId,
  markCancelled,
  markFailed,
  markTimedOut,
} from "../../../flowdown/runtime/pending-asks.js";
import { createRun } from "../../../flowdown/store/runs.js";
import { switchContactMode } from "../../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { notifyOperator as flowNotifyOperator, registerAskHumanVerbs } from "./askHuman.js";

const mockSend = vi.fn<(...args: unknown[]) => Promise<{ ok: true; messageId: string }>>(async () => ({
  ok: true,
  messageId: "m-1",
}));

vi.mock("../../../channels/runtime-channel-send.js", () => ({
  sendRuntimeChannelMessage: (...args: unknown[]) => mockSend(...args),
}));

vi.mock("../flowRuntimeGateway.js", () => ({
  isEmailSenderAllowed: () => true,
  injectMessageIntoSession: vi.fn(async () => undefined),
}));

vi.mock("../../../channels/flow-conversation-locks.js", () => ({
  claimConversationForRun: vi.fn(async () => undefined),
}));

function makeApi() {
  const methods = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
  const api = {
    registerGatewayMethod: (
      name: string,
      handler: (opts: {
        params?: Record<string, unknown>;
        respond: (ok: boolean, payload?: unknown) => void;
      }) => Promise<void> | void,
    ) => {
      methods.set(name, async (params) => {
        let out: unknown;
        await Promise.resolve(
          handler({
            params,
            respond: (ok, payload) => {
              out = ok ? payload : { ok: false, payload };
            },
          }),
        );
        return out;
      });
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as PlayerOnePluginApi;
  registerAskHumanVerbs(api);
  setOperatorOutboundSender(async ({ channel, target, text, request }) => {
    const to = operatorTargetAddress(channel, target);
    if (!to) {
      return { ok: false, error: "no_target_field" };
    }
    const accountId = target.account ?? target.accountId ?? undefined;
    const res = await mockSend(api, {
      channel,
      to,
      text,
      accountId,
      idempotencyKey: `op_${request.id}_${channel}`,
    });
    return {
      ok: true,
      messageId: res.messageId,
      accountId,
      conversationId: to,
    };
  });
  return { api, call: (name: string, params: Record<string, unknown>) => methods.get(name)!(params) };
}

beforeEach(() => {
  setOrchestrationDbPathForTests(":memory:");
  mockSend.mockClear();
  setOperatorOutboundSender(null);
});

afterEach(() => {
  setOperatorOutboundSender(null);
  stopOperatorDeadlineTimer();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

describe("flow askHuman / notifyHuman: N-08 levels and Urgent reason", () => {
  it("refuses urgent notifyHuman and askHuman without a one-line reason, and prepends it when given", async () => {
    const { call } = makeApi();
    const run = createRun({
      flowName: "billing-alerts",
      flowPath: "/tmp/billing-alerts/FLOW.md",
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      projectId: "proj-test",
      agentId: "main",
      sessionId: "sess-test",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
    });

    const contact = createContact({
      displayName: "Ops On-Call",
      kind: "operator",
      isPrimary: true,
    });
    // Operator-vouched Telegram row routed via Current mode naming Telegram.
    addChannel({
      contactId: contact.id,
      channel: "telegram",
      address: "tg-oncall",
      urgencies: ["critical"],
      priority: 10,
      verified: true,
      verifiedBy: "operator",
    });
    writeMigratedOperatorRouting({
      urgent: ["telegram"],
      normal: ["telegram"],
      low: ["telegram"],
    });

    const missingNotify = await call("flow.runtime.notifyHuman", {
      target: { kind: "contact", id: contact.id },
      message: "Payment webhook down",
      urgency: "urgent",
    });
    expect(missingNotify).toMatchObject({
      ok: false,
      payload: { error: "urgent_reason_required" },
    });
    expect(mockSend).not.toHaveBeenCalled();

    const sentNotify = await call("flow.runtime.notifyHuman", {
      target: { kind: "contact", id: contact.id },
      message: "Payment webhook down",
      urgency: "urgent",
      reason: "Checkout completions have dropped to zero.",
    });
    expect(sentNotify).toMatchObject({
      delivered: expect.arrayContaining([{ channel: "telegram", ok: true }]),
    });
    expect(mockSend).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        channel: "telegram",
        to: "tg-oncall",
        text: "Urgent: Checkout completions have dropped to zero.\n\nPayment webhook down",
      }),
    );

    mockSend.mockClear();
    const missingAsk = await call("flow.runtime.askHuman", {
      runId: run.id,
      target: { kind: "contact", id: contact.id },
      goal: "Pause outgoing invoices?",
      schema: { type: "object" },
      urgency: "critical",
    });
    expect(missingAsk).toMatchObject({ ok: false, payload: { error: "urgent_reason_required" } });
    expect(mockSend).not.toHaveBeenCalled();

    const sentAsk = await call("flow.runtime.askHuman", {
      runId: run.id,
      target: { kind: "contact", id: contact.id },
      goal: "Pause outgoing invoices?",
      schema: { type: "object" },
      urgency: "urgent",
      reason: "Duplicate invoice batch detected.",
    });
    expect(sentAsk).toMatchObject({ correlationId: expect.any(String) });
    expect(mockSend).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        channel: "telegram",
        to: "tg-oncall",
        text: expect.stringContaining("Urgent: Duplicate invoice batch detected.\n\nPause outgoing invoices?"),
      }),
    );
  });

  it("Probe C (P2-1): every mode x level delivers operator askHuman/notifyHuman and never fails with no_destination", async () => {
    const { api, call } = makeApi();
    const run = createRun({
      flowName: "probe-c-matrix",
      flowPath: "/tmp/probe-c-matrix/FLOW.md",
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      projectId: "proj-test",
      agentId: "main",
      sessionId: "sess-test",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
    });

    // Mai-shaped operator card: unverified WhatsApp, vouched primary email,
    // vouched Telegram, and a non-operator-vouched second email.
    const operator = createContact({
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    addChannel({
      contactId: operator.id,
      channel: "whatsapp",
      address: "wa-unverified",
      priority: 100,
      verified: false,
    });
    addChannel({
      contactId: operator.id,
      channel: "email",
      address: "operator-primary@example.com",
      priority: 80,
      verified: true,
      verifiedBy: "operator",
    });
    addChannel({
      contactId: operator.id,
      channel: "telegram",
      address: "tg-frank",
      priority: 50,
      verified: true,
      verifiedBy: "operator",
    });
    addChannel({
      contactId: operator.id,
      channel: "email",
      address: "operator-secondary@example.com",
      priority: 20,
      verified: true,
      verifiedBy: null,
    });

    const levels = ["urgent", "normal", "low"] as const;
    const modes: Array<{
      label: string;
      setup: () => void;
      expectExternalByLevel: Record<(typeof levels)[number], Array<{ channel: string; to: string }> | null>;
    }> = [
      {
        label: "current (empty routing)",
        setup: () => {
          writeMigratedOperatorRouting({});
          switchContactMode({ contactId: operator.id, modeId: "current" });
        },
        expectExternalByLevel: { urgent: null, normal: null, low: null },
      },
      {
        label: "current (telegram routing)",
        setup: () => {
          writeMigratedOperatorRouting({
            urgent: ["telegram", "in-app"],
            normal: ["telegram", "in-app"],
            low: ["telegram"],
          });
          switchContactMode({ contactId: operator.id, modeId: "current" });
        },
        expectExternalByLevel: {
          urgent: [{ channel: "telegram", to: "tg-frank" }],
          normal: [{ channel: "telegram", to: "tg-frank" }],
          low: [{ channel: "telegram", to: "tg-frank" }],
        },
      },
      {
        label: "work",
        setup: () => {
          switchContactMode({ contactId: operator.id, modeId: "work" });
        },
        expectExternalByLevel: {
          urgent: [
            { channel: "email", to: "operator-primary@example.com" },
            { channel: "telegram", to: "tg-frank" },
          ],
          normal: null,
          low: null,
        },
      },
      {
        label: "sleep",
        setup: () => {
          switchContactMode({ contactId: operator.id, modeId: "sleep" });
        },
        expectExternalByLevel: {
          urgent: [{ channel: "telegram", to: "tg-frank" }],
          normal: null,
          low: null,
        },
      },
      {
        label: "home",
        setup: () => {
          switchContactMode({ contactId: operator.id, modeId: "home" });
        },
        expectExternalByLevel: {
          urgent: [{ channel: "telegram", to: "tg-frank" }],
          normal: null,
          low: null,
        },
      },
      {
        label: "travelling",
        setup: () => {
          switchContactMode({ contactId: operator.id, modeId: "travelling" });
        },
        expectExternalByLevel: {
          urgent: [{ channel: "telegram", to: "tg-frank" }],
          normal: null,
          low: null,
        },
      },
    ];

    let inboxBridgedCorrelationId: string | null = null;
    let inboxBridgedRequestId: string | null = null;

    for (const mode of modes) {
      mode.setup();
      for (const level of levels) {
        mockSend.mockClear();
        const expectedExternal = mode.expectExternalByLevel[level];
        const reason = level === "urgent" ? `Urgent reason for ${mode.label}` : undefined;

        const notifyResult = (await call("flow.runtime.notifyHuman", {
          target: { kind: "operator" },
          message: `Notice ${mode.label} ${level}`,
          urgency: level,
          ...(reason ? { reason } : {}),
        })) as { delivered?: Array<{ channel: string; ok: boolean }>; error?: string };

        expect(notifyResult.error, `notifyHuman ${mode.label}/${level}`).toBeUndefined();
        expect(
          notifyResult.delivered?.some((d) => d.ok),
          `notifyHuman delivered ${mode.label}/${level}`,
        ).toBe(true);
        if (expectedExternal) {
          for (const expected of expectedExternal) {
            expect(mockSend).toHaveBeenCalledWith(
              expect.anything(),
              expect.objectContaining({
                channel: expected.channel,
                to: expected.to,
              }),
            );
          }
        } else {
          expect(mockSend).not.toHaveBeenCalled();
          expect(notifyResult.delivered).toEqual(expect.arrayContaining([{ channel: "in-app", ok: true }]));
        }
        const recorded = listOperatorRequests({ unreadNotices: true }).find((r) =>
          r.question.includes(`Notice ${mode.label} ${level}`),
        );
        expect(recorded, `inbox notice recorded for ${mode.label}/${level}`).toBeDefined();

        mockSend.mockClear();
        const askResult = (await call("flow.runtime.askHuman", {
          runId: run.id,
          target: { kind: "operator" },
          goal: `Question ${mode.label} ${level}?`,
          schema: { type: "object" },
          urgency: level,
          ...(reason ? { reason } : {}),
        })) as { correlationId?: string; error?: string };

        expect(askResult.error, `askHuman ${mode.label}/${level}`).toBeUndefined();
        expect(askResult.correlationId, `askHuman correlationId ${mode.label}/${level}`).toEqual(expect.any(String));
        if (expectedExternal) {
          for (const expected of expectedExternal) {
            expect(mockSend).toHaveBeenCalledWith(
              expect.anything(),
              expect.objectContaining({
                channel: expected.channel,
                to: expected.to,
              }),
            );
          }
        } else {
          expect(mockSend).not.toHaveBeenCalled();
        }
        const pending = listOperatorRequests({ status: "pending" }).find((r) =>
          r.question.includes(`Question ${mode.label} ${level}?`),
        );
        expect(pending, `inbox question recorded for ${mode.label}/${level}`).toBeDefined();
        if (mode.label === "sleep" && level === "normal" && askResult.correlationId && pending) {
          inboxBridgedCorrelationId = askResult.correlationId;
          inboxBridgedRequestId = pending.id;
        }
      }
    }

    // Never sent to unverified WhatsApp or unvouched second email across the whole matrix.
    for (const callArgs of mockSend.mock.calls) {
      const payload = callArgs[1] as { channel?: string; to?: string };
      expect(payload.channel).not.toBe("whatsapp");
      expect(payload.to).not.toBe("wa-unverified");
      expect(payload.to).not.toBe("operator-secondary@example.com");
    }

    // Answering an inbox-bridged flow ask completes the pending_asks row and emits ask.completed.
    expect(inboxBridgedCorrelationId).not.toBeNull();
    expect(inboxBridgedRequestId).not.toBeNull();
    const completedEvents: Array<{ type: string; correlationId?: string; payload?: unknown }> = [];
    const onBusEvent = (envelope: { event?: { type: string; correlationId?: string; payload?: unknown } }) => {
      if (envelope?.event?.type === "ask.completed") {
        completedEvents.push(envelope.event);
      }
    };
    const bus = getInternalBus();
    bus.on("runtime_v4.event", onBusEvent);
    try {
      const answered = await respondToOperatorRequest({
        requestId: inboxBridgedRequestId!,
        answer: "Approved after waking up",
        via: "in-app",
      });
      expect(answered.ok).toBe(true);
      const completedAsk = getAskByCorrelationId(inboxBridgedCorrelationId!);
      expect(completedAsk?.status).toBe("completed");
      expect(completedAsk?.resultPayload).toMatchObject({ text: "Approved after waking up" });
      expect(completedEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "ask.completed",
            correlationId: inboxBridgedCorrelationId,
          }),
        ]),
      );
    } finally {
      bus.off("runtime_v4.event", onBusEvent);
    }

    // Exported refusal helper notifyOperator(api, message) lands in the inbox under Sleep instead of vanishing.
    switchContactMode({ contactId: operator.id, modeId: "sleep" });
    mockSend.mockClear();
    await flowNotifyOperator(api, "Flow refused bad caller input");
    expect(mockSend).not.toHaveBeenCalled();
    const refusalNotice = listOperatorRequests({ unreadNotices: true }).find((r) =>
      r.question.includes("Flow refused bad caller input"),
    );
    expect(refusalNotice).toBeDefined();
  });

  it("Probe E2 (P3-9): inbox-floor flow ask under Sleep has no 5m idle timeout so morning answers still resume the flow", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startMs = Date.parse("2026-11-30T23:00:00.000Z");
    vi.setSystemTime(startMs);
    try {
      const { call } = makeApi();
      const run = createRun({
        flowName: "overnight-approval",
        flowPath: "/tmp/overnight-approval/FLOW.md",
        workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
        projectId: "proj-test",
        agentId: "main",
        sessionId: "sess-test",
        inputs: {},
        triggeredBy: { kind: "manual", ref: "test" },
      });

      const operator = createContact({
        displayName: "Frank",
        kind: "operator",
        isPrimary: true,
      });
      switchContactMode({ contactId: operator.id, modeId: "sleep", now: startMs });

      const asked = (await call("flow.runtime.askHuman", {
        runId: run.id,
        target: { kind: "operator" },
        goal: "Approve overnight batch?",
        schema: { type: "object" },
        urgency: "normal",
      })) as { correlationId?: string; error?: string };
      expect(asked.error).toBeUndefined();
      expect(asked.correlationId).toEqual(expect.any(String));

      const pendingAsk = getAskByCorrelationId(asked.correlationId!);
      expect(pendingAsk?.idleTimeoutMs).toBe(0);

      // Advance 8 hours (well past the 5-minute default idle timeout, inside 24h inbox lifetime).
      vi.setSystemTime(startMs + 8 * 3600_000);
      expect(findDueTimeouts()).toEqual([]);

      const inboxItem = listOperatorRequests({ status: "pending" }).find((r) =>
        r.question.includes("Approve overnight batch?"),
      );
      expect(inboxItem).toBeDefined();

      const answered = await respondToOperatorRequest({
        requestId: inboxItem!.id,
        answer: "Approved in the morning",
        via: "in-app",
      });
      expect(answered.ok).toBe(true);
      expect(answered.sourceHandled).toBe(true);
      expect(getAskByCorrelationId(asked.correlationId!)?.status).toBe("completed");
      expect(getAskByCorrelationId(asked.correlationId!)?.resultPayload).toMatchObject({
        text: "Approved in the morning",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("P3-10 (kills M12): non-operator contacts with no reachable channel still return no_destination and never enter the operator inbox", async () => {
    const { call } = makeApi();
    const run = createRun({
      flowName: "customer-outreach",
      flowPath: "/tmp/customer-outreach/FLOW.md",
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      projectId: "proj-test",
      agentId: "main",
      sessionId: "sess-test",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
    });

    createContact({
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    const customer = createContact({
      displayName: "Unreachable Customer",
      kind: "customer",
      isPrimary: false,
    });

    const askRes = await call("flow.runtime.askHuman", {
      runId: run.id,
      target: { kind: "contact", id: customer.id },
      goal: "Confirm your shipping address?",
      schema: { type: "object" },
      urgency: "normal",
    });
    expect(askRes).toMatchObject({
      ok: false,
      payload: { error: "no_destination" },
    });
    expect(
      listOperatorRequests({ status: "pending" }).find((r) => r.question.includes("Confirm your shipping address?")),
    ).toBeUndefined();

    const notifyRes = await call("flow.runtime.notifyHuman", {
      target: { kind: "contact", id: customer.id },
      message: "Your order shipped",
      urgency: "normal",
    });
    expect(notifyRes).toMatchObject({
      ok: false,
      payload: { error: "notify_no_destination" },
    });
    expect(
      listOperatorRequests({ unreadNotices: true }).find((r) => r.question.includes("Your order shipped")),
    ).toBeUndefined();
  });

  it("cancelling, failing, or timing out an inbox-floor flow ask also cancels its linked operator_requests row", async () => {
    const { call } = makeApi();
    const run = createRun({
      flowName: "inbox-floor-terminal",
      flowPath: "/tmp/inbox-floor-terminal/FLOW.md",
      workspaceId: DEFAULT_CONTACTS_WORKSPACE_ID,
      projectId: "proj-test",
      agentId: "main",
      sessionId: "sess-test",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
    });

    const operator = createContact({
      displayName: "Frank",
      kind: "operator",
      isPrimary: true,
    });
    switchContactMode({ contactId: operator.id, modeId: "sleep" });

    const cases = [
      {
        label: "cancelled",
        goal: "Cancel me from flow?",
        end: (correlationId: string) => markCancelled(correlationId, "run_stopped"),
        expectedReason: "flow_ask_cancelled:run_stopped",
      },
      {
        label: "failed",
        goal: "Fail me from flow?",
        end: (correlationId: string) => markFailed(correlationId, "step_aborted"),
        expectedReason: "flow_ask_failed:step_aborted",
      },
      {
        label: "timed_out",
        goal: "Time me out from flow?",
        end: (correlationId: string) => markTimedOut(correlationId, "hard_deadline"),
        expectedReason: "flow_ask_timed_out:hard_deadline",
      },
    ] as const;

    for (const c of cases) {
      const asked = (await call("flow.runtime.askHuman", {
        runId: run.id,
        target: { kind: "operator" },
        goal: c.goal,
        schema: { type: "object" },
        urgency: "normal",
      })) as { correlationId?: string; error?: string };
      expect(asked.error, c.label).toBeUndefined();
      expect(asked.correlationId, c.label).toEqual(expect.any(String));

      const ask = getAskByCorrelationId(asked.correlationId!);
      const operatorRequestId = (ask?.metadata as { operatorRequestId?: string } | null)?.operatorRequestId;
      expect(operatorRequestId, c.label).toEqual(expect.any(String));
      expect(getOperatorRequest(operatorRequestId!)?.status, c.label).toBe("pending");

      c.end(asked.correlationId!);

      const after = getOperatorRequest(operatorRequestId!);
      expect(after?.status, c.label).toBe("cancelled");
      expect(after?.cancelReason, c.label).toBe(c.expectedReason);
      expect(
        listOperatorRequests({ status: "pending" }).find((r) => r.id === operatorRequestId),
        c.label,
      ).toBeUndefined();
    }
  });
});
