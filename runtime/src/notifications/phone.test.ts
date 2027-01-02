import { describe, expect, it, vi } from "vitest";
import { inboxEntryWebPath, type NotificationDeliveryInput } from "./contract.js";
import { createPhoneNotificationChannel, type PhoneRingOutcome, shouldRingPhone } from "./phone.js";

const URGENT: NotificationDeliveryInput = {
  itemId: "req-1",
  kind: "notice",
  level: "urgent",
  tags: ["source:agent", "kind:notice"],
  reason: "Production is down",
  senderName: "Main",
  senderAgentId: "main",
  text: "The deploy is stuck",
  chatId: "agent:main:main",
  expectReply: false,
  routedByOperatorMode: true,
};

describe("shouldRingPhone", () => {
  it("rings for an Urgent question, approval, notice or info entry with its reason, from a chat, routed by the operator's mode", () => {
    for (const kind of ["question", "approval", "notice", "info"] as const) {
      expect(shouldRingPhone({ ...URGENT, kind })).toEqual({
        itemId: "req-1",
        chatId: "agent:main:main",
        reason: "Production is down",
        senderAgentId: "main",
      });
    }
  });

  it("never rings otherwise", () => {
    const { routedByOperatorMode: _routed, ...notRouted } = URGENT;
    for (const input of [
      notRouted,
      { ...URGENT, level: "normal" as const },
      { ...URGENT, level: "low" as const },
      { ...URGENT, kind: "test" as const },
      { ...URGENT, kind: "reply" as const },
      { ...URGENT, reason: "  " },
      { ...URGENT, reason: undefined },
      { ...URGENT, chatId: undefined },
      { ...URGENT, itemId: undefined },
    ]) {
      expect(shouldRingPhone(input)).toBeNull();
    }
  });
});

describe("the phone channel's delivery", () => {
  it("rings, then queues the ordinary notification", async () => {
    const order: string[] = [];
    const channel = createPhoneNotificationChannel({
      hasPhone: () => true,
      notify: async () => {
        order.push("notify");
        return true;
      },
      ring: async () => {
        order.push("ring");
        return { rung: 1, phones: 1 };
      },
    });
    expect(await channel.deliver(URGENT)).toEqual({ ok: true });
    expect(order).toEqual(["ring", "notify"]);
  });

  it("fails when phones could be rung and none took it, or the ring threw, and still queues the notification", async () => {
    const notify = vi.fn(async () => true);
    const refused = createPhoneNotificationChannel({
      hasPhone: () => true,
      notify,
      ring: async () => ({ rung: 0, phones: 1 }),
    });
    expect(await refused.deliver(URGENT)).toEqual({ ok: false, error: "call_not_rung" });
    const threw = createPhoneNotificationChannel({
      hasPhone: () => true,
      notify,
      ring: async () => {
        throw new Error("boom");
      },
    });
    expect(await threw.deliver(URGENT)).toEqual({ ok: false, error: "call_not_rung" });
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("does not ring for an item it should not, and answers as before", async () => {
    const ring = vi.fn(async () => ({ rung: 1, phones: 1 }));
    const channel = createPhoneNotificationChannel({ hasPhone: () => true, notify: async () => false, ring });
    expect(await channel.deliver({ ...URGENT, level: "normal" })).toEqual({ ok: false, error: "no_phone_registered" });
    expect(ring).not.toHaveBeenCalled();
  });
});

describe("a phone registered only for calls", () => {
  const callOnly = (ring?: () => Promise<PhoneRingOutcome>) =>
    createPhoneNotificationChannel({
      hasPhone: () => false,
      hasCallPhone: () => true,
      notify: async () => false,
      ...(ring ? { ring } : {}),
    });

  it("makes the channel available, and only when there is such a phone", () => {
    expect(callOnly().canDeliverNow()).toEqual({ ok: true });
    const none = createPhoneNotificationChannel({
      hasPhone: () => false,
      hasCallPhone: () => false,
      notify: async () => false,
    });
    expect(none.canDeliverNow()).toEqual({ ok: false, reason: "no_phone_registered" });
    // A port without the check is as before.
    const before = createPhoneNotificationChannel({ hasPhone: () => false, notify: async () => false });
    expect(before.canDeliverNow()).toEqual({ ok: false, reason: "no_phone_registered" });
  });

  it("counts a ring that was taken as delivered, though no ordinary notification could be queued", async () => {
    const ring = vi.fn(async (): Promise<PhoneRingOutcome> => ({ rung: 1, phones: 1 }));
    expect(await callOnly(ring).deliver(URGENT)).toEqual({ ok: true });
    expect(ring).toHaveBeenCalledOnce();
  });

  it("fails a ring that none took, as for any phone", async () => {
    expect(await callOnly(async () => ({ rung: 0, phones: 1 })).deliver(URGENT)).toEqual({
      ok: false,
      error: "call_not_rung",
    });
  });

  it("turns an ordinary notice away, marked as not for this channel", async () => {
    const ring = vi.fn(async (): Promise<PhoneRingOutcome> => ({ rung: 1, phones: 1 }));
    const channel = callOnly(ring);
    for (const input of [
      { ...URGENT, level: "normal" as const },
      { ...URGENT, routedByOperatorMode: undefined },
    ]) {
      expect(await channel.deliver(input)).toEqual({
        ok: false,
        error: "no_phone_registered",
        notForThisChannel: true,
      });
    }
    expect(ring).not.toHaveBeenCalled();
  });

  it("does not mark a refusal for an item that should have rung but found no phone to ring", async () => {
    expect(await callOnly(async () => "no-phone").deliver(URGENT)).toEqual({
      ok: false,
      error: "no_phone_registered",
    });
  });

  it("does not mark a phone with ordinary registrations whose notification could not be queued", async () => {
    const channel = createPhoneNotificationChannel({ hasPhone: () => true, notify: async () => false });
    expect(await channel.deliver({ ...URGENT, level: "normal" })).toEqual({
      ok: false,
      error: "no_phone_registered",
    });
  });
});

describe("inboxEntryWebPath", () => {
  it("builds the Dashboard Live arc entry path and encodes the item id", () => {
    expect(inboxEntryWebPath("op_42")).toBe("/inbox/op_42");
    expect(inboxEntryWebPath(" req:1/2 ")).toBe("/inbox/req%3A1%2F2");
  });
});
