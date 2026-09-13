import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { HumanConversation } from "flowdown-runtime/conversation";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

runner.scenario("a booking request is answered by the flow itself", (t) => {
  t.feedAgent("booking", "read", { kind: "booking_request", summary: "Four people, Friday 8pm" });
  return {
    trigger: {
      channel: "email",
      accountId: "bookings",
      senderId: "guest@example.com",
      messageType: "text",
      messageId: "<booking-1@example.com>",
      subject: "Table for four",
      text: "Could we have a table for four on Friday at 8pm?",
    },
    expect: (x) => {
      x.usedLlmRouter("booking");
      x.routedVia("booking_request");
      x.resultContains({ ok: true, code: "booking_acknowledged", answered: true });
      x.sent("sender", /Four people, Friday 8pm/);
    },
  };
});

runner.scenario("a message that is not a booking is still this flow's to answer", (t) => {
  t.feedAgent("booking", "read", { kind: "not_a_booking" });
  return {
    trigger: {
      channel: "email",
      accountId: "bookings",
      senderId: "vendor@example.com",
      messageType: "text",
      messageId: "<vendor-1@example.com>",
      subject: "Partnership opportunity",
      text: "We would like to discuss a partnership.",
    },
    expect: (x) => {
      x.routedVia("not_a_booking");
      x.resultContains({ ok: true, code: "declined_not_a_booking", answered: true });
      // The claim means no agent picks this up behind the flow, so the flow
      // has to say something rather than finish quietly.
      x.sent("sender", /nobody here will read this message/);
    },
  };
});

runner.scenario("an unusable read is refused rather than guessed at", (t) => {
  t.feedAgent("booking", "read", { kind: "booking_request" });
  return {
    trigger: {
      channel: "email",
      accountId: "bookings",
      senderId: "guest@example.com",
      messageType: "text",
      messageId: "<unreadable-1@example.com>",
      subject: "Table",
      text: "asdfgh",
    },
    expect: (x) => {
      x.resultContains({ ok: false, code: "READ_INVALID" });
      x.notSent(/booking request/);
    },
  };
});

runner.scenario("a redelivered mail is answered once", (t) => {
  t.feedAgent("booking", "read", { kind: "booking_request", summary: "Two people, Saturday 7pm" });
  const event = {
    channel: "email",
    accountId: "bookings",
    senderId: "guest@example.com",
    messageType: "text",
    messageId: "<booking-2@example.com>",
    subject: "Table for two",
    text: "Saturday at 7pm for two, please.",
  };
  return {
    wakes: [event, event],
    expect: (x) => {
      x.routedVia("duplicate");
      x.resultContains({ ok: true, code: "already_handled", duplicate: true });
      x.observed(
        () => HumanConversation.__test.observe({
          conversationKind: "human",
          conversationId: "sender",
          kind: "send",
        }).length === 1,
        "one reply to the sender for a redelivered mail",
      );
    },
  };
});

await runner.run();
