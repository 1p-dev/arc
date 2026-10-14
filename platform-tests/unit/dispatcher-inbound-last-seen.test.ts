/**
 * An inbound channel message (Telegram, WhatsApp, email) from somebody in the
 * contacts directory marks their contact as heard from, through the one
 * throttled writer, from the contact the enrichment's own read returned: no
 * second read, and never holding the event. A sender nobody has on file costs
 * nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const contacts = vi.hoisted(() => ({
  findChannelByAddress: vi.fn(),
  touchContactLastSeen: vi.fn(async () => true),
}));

vi.mock("../../runtime/src/flowdown/runtime/contacts.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findChannelByAddress: contacts.findChannelByAddress,
  touchContactLastSeen: contacts.touchContactLastSeen,
}));
vi.mock("../../runtime/src/flowdown/runtime/pending-asks.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findOpenAskAwaitingInboundFrom: vi.fn(() => null),
  listOpenAsksForMediator: vi.fn(() => []),
}));
vi.mock("../../runtime/src/flowdown/runtime/run-waits.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listOpenWaits: vi.fn(() => []),
}));

import { startDispatcher, stopDispatcher } from "../../runtime/src/gateway/player-one-registrations/runtime/dispatcher.js";

type Hook = (event: unknown, ctx: unknown) => unknown;

function install(): Hook {
  const hooks = new Map<string, Hook[]>();
  startDispatcher({
    on(name: string, handler: Hook) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never);
  const received = hooks.get("message_received")?.[0];
  if (!received) {
    throw new Error("no message_received hook");
  }
  return received;
}

const STARTED = "__dispatcherV4Started";
const SEEN = "2026-09-24T09:00:00.000Z";

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  delete (globalThis as Record<string, unknown>)[STARTED];
});

afterEach(() => {
  stopDispatcher();
  delete (globalThis as Record<string, unknown>)[STARTED];
  vi.useRealTimers();
});

describe("an inbound channel message marks its sender heard from", () => {
  it("touches the contact the enrichment found, with the last-seen time that read returned", async () => {
    contacts.findChannelByAddress.mockReturnValue({
      contact: { id: "contact_betsy", displayName: "Betsy", kind: "customer", lastSeenAt: SEEN },
      channel: { id: "cch_betsy" },
    });
    const received = install();

    await received({ channel: "telegram", senderId: "4242", content: "hello" }, { conversationId: "chat-1" });

    expect(contacts.touchContactLastSeen).toHaveBeenCalledTimes(1);
    expect(contacts.touchContactLastSeen).toHaveBeenCalledWith("contact_betsy", SEEN);
  });

  it("costs nothing for a sender nobody has on file", async () => {
    contacts.findChannelByAddress.mockReturnValue(null);
    const received = install();

    await received({ channel: "telegram", senderId: "9999", content: "hello" }, { conversationId: "chat-2" });

    expect(contacts.findChannelByAddress).toHaveBeenCalled();
    expect(contacts.touchContactLastSeen).not.toHaveBeenCalled();
  });
});
