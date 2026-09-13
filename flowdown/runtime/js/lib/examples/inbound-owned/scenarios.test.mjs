import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

// The flow speaks to nobody: no agent ask, no send. That is the whole claim a
// deterministic inbound flow makes, so every scenario asserts it.
const spokeToNobody = (x) =>
  x.observed((log) => log.length === 0, "no agent ask and no send: this flow answers nobody");

runner.scenario("a receipt is filed on the normalised fields alone", () => ({
  trigger: {
    channel: "email",
    accountId: "receipts",
    senderId: "billing@supplier.example",
    messageType: "text",
    messageId: "<rcp-1@example.com>",
    subject: "Invoice 4471",
    text: "Your invoice for March is attached.",
    timestamp: 1773532800000,
  },
  expect: (x) => {
    x.routedVia("filed");
    x.resultContains({
      ok: true,
      code: "filed",
      channel: "email",
      accountId: "receipts",
      senderId: "billing@supplier.example",
      subject: "Invoice 4471",
      messageId: "<rcp-1@example.com>",
      receivedAt: 1773532800000,
      hasText: true,
    });
    spokeToNobody(x);
  },
}));

runner.scenario("an attachment-only mail is filed with its empty body recorded", () => ({
  trigger: {
    channel: "email",
    accountId: "receipts",
    senderId: "noreply@courier.example",
    messageType: "text",
    messageId: "<delivery-note@example.com>",
    subject: "Delivery note",
    text: "",
    timestamp: 1773533800000,
  },
  expect: (x) => {
    x.resultContains({ ok: true, code: "filed", hasText: false });
    spokeToNobody(x);
  },
}));

runner.scenario("a redelivered mail is filed once", () => {
  const event = {
    channel: "email",
    accountId: "receipts",
    senderId: "billing@supplier.example",
    messageType: "text",
    messageId: "<rcp-2@example.com>",
    subject: "Invoice 4472",
    text: "April invoice attached.",
    timestamp: 1773534800000,
  };
  return {
    wakes: [event, event],
    expect: (x) => {
      x.routedVia("duplicate");
      x.resultContains({ ok: true, code: "already_filed", duplicate: true });
      spokeToNobody(x);
    },
  };
});

runner.scenario("a malformed trigger is refused by code rather than guessed at", () => ({
  trigger: {
    accountId: "receipts",
    messageType: "text",
    messageId: "<no-channel@example.com>",
    text: "Who sent this, and down what?",
  },
  expect: (x) => {
    x.resultContains({ ok: false, code: "MALFORMED_TRIGGER" });
    spokeToNobody(x);
  },
}));

await runner.run();
