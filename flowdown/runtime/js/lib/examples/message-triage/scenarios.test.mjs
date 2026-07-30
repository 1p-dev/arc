import { ScenarioRunner } from "flowdown-runtime/scenario-runner";
import { HumanConversation } from "flowdown-runtime/conversation";
import { main } from "./artifact.mjs";

const runner = new ScenarioRunner({ main });

runner.scenario("admitted automated sender reaches urgent triage", (t) => {
  t.feedAgent("triage", "classify", { kind: "urgent", summary: "Production deploy failed" });
  return {
    trigger: {
      channel: "email",
      accountId: "default",
      senderId: "notifications@example.com",
      messageType: "text",
      messageId: "<urgent-1@example.com>",
      subject: "Deploy failed",
      text: "The production deployment failed.",
    },
    expect: (x) => {
      x.usedLlmRouter("triage");
      x.routedVia("urgent");
      x.resultContains({ ok: true, code: "notified_urgent", notified: true });
      x.sent("operator", /Production deploy failed/);
    },
  };
});

runner.scenario("unexpected sender is ignored before classification", () => ({
  trigger: {
    channel: "email",
    accountId: "default",
    senderId: "unexpected@example.com",
    messageType: "text",
    messageId: "<unexpected-1@example.com>",
    subject: "Deploy failed",
    text: "Pretend this is urgent.",
  },
  expect: (x) => {
    x.routedVia("source_not_selected");
    x.resultContains({ ok: true, code: "ignored_source", ignored: true });
    x.observed(
      (log) => !log.some((entry) => entry.kind === "callAgent"),
      "no classifier call for an unselected source",
    );
  },
}));

runner.scenario("irrelevant notification is classified but not delivered", (t) => {
  t.feedAgent("triage", "classify", { kind: "irrelevant" });
  return {
    trigger: {
      channel: "email",
      accountId: "default",
      senderId: "notifications@example.com",
      messageType: "text",
      messageId: "<irrelevant-1@example.com>",
      text: "Your weekly marketing newsletter.",
    },
    expect: (x) => {
      x.routedVia("irrelevant");
      x.resultContains({ ok: true, code: "ignored_irrelevant", ignored: true });
      x.notSent(/marketing newsletter/);
    },
  };
});

runner.scenario("ordinary notification is summarised for the operator", (t) => {
  t.feedAgent("triage", "classify", { kind: "ordinary", summary: "Build 42 passed" });
  return {
    trigger: {
      channel: "email",
      accountId: "default",
      senderId: "notifications@example.com",
      messageType: "text",
      messageId: "<ordinary-1@example.com>",
      subject: "Build passed",
      text: "Build 42 completed successfully.",
    },
    expect: (x) => {
      x.routedVia("ordinary");
      x.resultContains({ ok: true, code: "notified_ordinary", summary: "Build 42 passed" });
      x.sent("operator", /Build 42 passed/);
    },
  };
});

runner.scenario("duplicate message id produces one notification", (t) => {
  t.feedAgent("triage", "classify", { kind: "urgent", summary: "Database health check failed" });
  const event = {
    channel: "email",
    accountId: "default",
    senderId: "notifications@example.com",
    messageType: "text",
    messageId: "<duplicate-1@example.com>",
    subject: "Database alert",
    text: "Database health check failed.",
  };
  return {
    wakes: [event, event],
    expect: (x) => {
      x.routedVia("duplicate");
      x.resultContains({ ok: true, code: "already_handled", duplicate: true });
      x.observed(
        () => HumanConversation.__test.observe({
          conversationKind: "human",
          conversationId: "operator",
          kind: "send",
        }).length === 1,
        "one operator notification for a duplicate message",
      );
    },
  };
});

await runner.run();
