import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addChannel, createContact, DEFAULT_CONTACTS_WORKSPACE_ID } from "../../../flowdown/runtime/contacts.js";
import { createRun } from "../../../flowdown/store/runs.js";
import { switchContactMode } from "../../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { registerAskHumanVerbs } from "./askHuman.js";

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
  return { call: (name: string, params: Record<string, unknown>) => methods.get(name)!(params) };
}

beforeEach(() => {
  setOrchestrationDbPathForTests(":memory:");
  mockSend.mockClear();
});

afterEach(() => {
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
    // Operator-vouched Telegram row routed via Work mode (`urgent: ["*"]`).
    addChannel({
      contactId: contact.id,
      channel: "telegram",
      address: "tg-oncall",
      urgencies: ["critical"],
      priority: 10,
      verified: true,
      verifiedBy: "operator",
    });
    switchContactMode({ contactId: contact.id, modeId: "work" });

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
    expect(sentNotify).toEqual({ delivered: [{ channel: "telegram", ok: true }] });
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
        text: "Urgent: Duplicate invoice batch detected.\n\nPause outgoing invoices?",
      }),
    );
  });
});
