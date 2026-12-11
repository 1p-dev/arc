/**
 * D-1211: Email replies never settle operator-addressed flow asks — including
 * when the email From matches one of the operator's own addresses on their
 * primary operator contact card — while non-operator contact asks (customers,
 * suppliers) remain answerable by email.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addChannel, createContact, MAIN_LIST_ID } from "../../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../../flowdown/runtime/operator-card.js";
import { createAsk, getAskByCorrelationId } from "../../../flowdown/runtime/pending-asks.js";
import { createRun } from "../../../flowdown/store/runs.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../../projects/types.js";
import { __dispatcherTesting } from "./dispatcher.js";

const { normaliseChannelMessage, tryCompletePendingAskFromInbound } = __dispatcherTesting;

let tmpDir: string;
let primaryOperatorId: string;
let customerContactId: string;
let runId: string;

function makeEmailEvent(from: string, text: string) {
  const event = normaliseChannelMessage(
    {
      from,
      content: text,
      metadata: { originatingChannel: "email", senderId: from },
    },
    { channelId: "email", accountId: "assistant", conversationId: from },
  );
  if (!event) {
    throw new Error("failed to normalise email event");
  }
  return event;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-dispatcher-email-asks-"));
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));

  const op = ensureOperatorCard();
  primaryOperatorId = op.id;
  addChannel({
    contactId: primaryOperatorId,
    channel: "email",
    account: "assistant",
    address: "frank@example.com",
    verified: true,
    verifiedBy: "operator",
  });

  const customer = createContact({
    listId: MAIN_LIST_ID,
    displayName: "Acme Supplier",
    kind: "customer",
  });
  customerContactId = customer.id;
  addChannel({
    contactId: customerContactId,
    channel: "email",
    account: "assistant",
    address: "supplier@example.com",
  });

  const run = createRun({
    flowName: "approval-flow",
    flowPath: path.join(tmpDir, "FLOW.md"),
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: "sess-1",
    workspaceId: "ws-1",
    projectId: DEFAULT_PROJECT_ID,
  });
  runId = run.id;
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("dispatcher flow ask completion over email (D-1211)", () => {
  it("refuses an email from the operator's address even when matched as a contact on an operator-addressed ask", async () => {
    const ask = createAsk({
      correlationId: "cor-op-1",
      kind: "human",
      ownerRunId: runId,
      target: {
        original: { kind: "operator" },
        resolved: {
          channel: "email",
          accountId: "assistant",
          address: "frank@example.com",
          contactId: primaryOperatorId,
        },
        pattern: "channel_send",
      },
      goal: "Approve wire transfer?",
      schema: {},
      idleTimeoutMs: 60_000,
      hardTimeoutMs: 600_000,
    });

    const event = makeEmailEvent("frank@example.com", "Approved");
    const result = await tryCompletePendingAskFromInbound({ logger: { warn: vi.fn(), info: vi.fn() } } as never, event);
    expect(result).toBeNull();
    expect(getAskByCorrelationId(ask.correlationId)?.status).toBe("open");
  });

  it("refuses a direct-channel or contact-id ask addressed to the operator's email (including +tag variants)", async () => {
    const contactAsk = createAsk({
      correlationId: "cor-op-contact",
      kind: "human",
      ownerRunId: runId,
      target: {
        original: { kind: "contact", id: primaryOperatorId },
        resolved: {
          channel: "email",
          accountId: "assistant",
          address: "frank@example.com",
          contactId: primaryOperatorId,
        },
        pattern: "channel_send",
      },
      goal: "Confirm deploy?",
      schema: {},
      idleTimeoutMs: 60_000,
      hardTimeoutMs: 600_000,
    });

    const plusReply = makeEmailEvent("frank+ops@example.com", "Yes");
    await expect(
      tryCompletePendingAskFromInbound({ logger: { warn: vi.fn(), info: vi.fn() } } as never, plusReply),
    ).resolves.toBeNull();
    expect(getAskByCorrelationId(contactAsk.correlationId)?.status).toBe("open");

    const directAsk = createAsk({
      correlationId: "cor-op-direct",
      kind: "human",
      ownerRunId: runId,
      target: {
        original: { kind: "channel", channel: "email", to: "frank@example.com" },
        resolved: {
          channel: "email",
          accountId: "assistant",
          address: "frank@example.com",
        },
        pattern: "channel_send",
      },
      goal: "Direct email ask to operator address",
      schema: {},
      idleTimeoutMs: 60_000,
      hardTimeoutMs: 600_000,
    });

    const exactReply = makeEmailEvent("frank@example.com", "Yes");
    await expect(
      tryCompletePendingAskFromInbound({ logger: { warn: vi.fn(), info: vi.fn() } } as never, exactReply),
    ).resolves.toBeNull();
    expect(getAskByCorrelationId(directAsk.correlationId)?.status).toBe("open");
  });

  it("still completes a flow ask addressed to a non-operator contact over email", async () => {
    const customerAsk = createAsk({
      correlationId: "cor-customer-1",
      kind: "human",
      ownerRunId: runId,
      target: {
        original: { kind: "contact", id: customerContactId },
        resolved: {
          channel: "email",
          accountId: "assistant",
          address: "supplier@example.com",
          contactId: customerContactId,
        },
        pattern: "channel_send",
      },
      goal: "Send us the updated quote.",
      schema: {},
      idleTimeoutMs: 60_000,
      hardTimeoutMs: 600_000,
    });

    const reply = makeEmailEvent("supplier@example.com", "Quote is EUR 450.");
    const result = await tryCompletePendingAskFromInbound({ logger: { warn: vi.fn(), info: vi.fn() } } as never, reply);
    expect(result).toEqual({
      correlationId: customerAsk.correlationId,
      ownerRunId: runId,
    });
    expect(getAskByCorrelationId(customerAsk.correlationId)?.status).toBe("completed");
  });
});
