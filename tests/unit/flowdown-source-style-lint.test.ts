import { describe, expect, it } from "vitest";
import { parseFlow } from "../../easyclaw/src/flowdown/lib/parser.js";
import { runPass1 } from "../../easyclaw/src/flowdown/lib/pass1.js";

function lint(source: string) {
  const flow = parseFlow(source, "FLOW.md");
  return runPass1(flow, { rawContent: source });
}

function baseFlow(stepBody: string): string {
  return `# Flow: support-review

> Review unread support emails.

## Trigger
Every weekday morning.

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to approvals, recipients, external side effects, or final outputs.

### Notes
Use the source flow and run events to judge failures.

## Steps

### Review emails
${stepBody}

## On Flow Error
Notify the operator and **STOP**
`;
}

describe("Flowdown source style linting", () => {
  it("rejects runtime state mechanics in business-readable source", () => {
    const results = lint(baseFlow(`On first entry, read queue from previousResults["Collect unread support emails"] and move it into stepScratchpad with an empty outcomes list.
On each later entry, pop the next email from stepScratchpad.

**RETURN** the final summary`));

    const y4 = results.filter((result) => result.rule === "Y4");
    expect(y4.length).toBeGreaterThanOrEqual(1);
    expect(y4.every((result) => result.status === "error")).toBe(true);
  });

  it("allows plain business iteration without implementation plumbing", () => {
    const results = lint(baseFlow(`Review every unread support email.
Classify each email as support, sales, spam, or needs operator attention.
Escalate any risky message before sending a reply.

**RETURN** the final summary`));

    expect(results.find((result) => result.rule === "Y4")?.status).toBe("pass");
    expect(results.find((result) => result.rule === "Y5")?.status).toBe("pass");
    expect(results.find((result) => result.rule === "Y6")?.status).toBe("pass");
  });

  it("rejects fenced JSON trigger config and JSON return literals in source", () => {
    const results = lint(`# Flow: support-review

> Review unread support emails.

## Trigger
Run every weekday morning.

\`\`\`json
[{ "type": "cron", "schedule": "0 9 * * MON-FRI" }]
\`\`\`

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to approvals, recipients, external side effects, or final outputs.

### Notes
Use the source flow and run events to judge failures.

## Steps

### Review emails
Check the inbox.

**IF** no emails are waiting
- **RETURN** { "handled": 0, "sent": 0 }

## On Flow Error
Notify the operator and **STOP**
`);

    const y5 = results.filter((result) => result.rule === "Y5");
    expect(y5.length).toBeGreaterThanOrEqual(2);
    expect(y5.every((result) => result.status === "error")).toBe(true);
  });

  it("rejects technical placeholders in business source", () => {
    const results = lint(baseFlow(`Check \`support_inbox\` for unread emails.
Return each email with the identifiers needed for replying and logging.

**RETURN** the final summary`));

    const y6 = results.filter((result) => result.rule === "Y6");
    expect(y6.length).toBeGreaterThanOrEqual(2);
    expect(y6.every((result) => result.status === "error")).toBe(true);
  });

  it("allows exact snake_case result fields and business outcome values", () => {
    const results = lint(`# Flow: returns-decision

> Decide whether a returned item qualifies for a refund.

## Entry Point
- \`days_since_purchase\` (integer, required) — whole days since purchase
- Return \`decision_code\`, \`ok\`, and \`reason\` to the caller.

## Business Rules
- The exact outcome codes are \`refund_due\`, \`store_credit\`, and \`declined_used\`.

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to the return decision or its exact outcome codes.

### Notes
The outcome codes are a contract with the caller.

## Steps

### Decide the return
**IF** the item has been used
  - the outcome is \`declined_used\`
  - **RETURN** the decision

**ELSE**
  - the outcome is \`refund_due\`
  - **RETURN** the decision

## On Flow Error
Report that no decision was produced and **STOP**
`);

    const y6Errors = results.filter(
      (result) => result.rule === "Y6" && result.status !== "pass",
    );
    expect(y6Errors).toEqual([]);
  });

  it("does not let a valid outcome mask a binding placeholder on the same line", () => {
    const results = lint(baseFlow(`The exact outcome codes are \`refund_due\` and \`store_credit\`; write the decision to \`support_inbox\`.

**RETURN** the final summary`));

    const y6Errors = results.filter(
      (result) => result.rule === "Y6" && result.status !== "pass",
    );
    expect(y6Errors).toHaveLength(1);
    expect(y6Errors[0]?.status).toBe("error");
  });

  it("rejects tool-bound capability ids in step bodies", () => {
    // Y6 was updated to allow backticked capability ids inside `## Requires`
    // (the documented place to declare them) but still flags them in step
    // bodies, where source should read like plain business language.
    const results = lint(`# Flow: support-review

> Review unread support emails.

## Trigger
Run every weekday morning.

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to approvals, recipients, external side effects, or final outputs.

### Notes
Use the source flow and run events to judge failures.

## Steps

### Review emails
Pull unread messages from \`service:support-inbox\` and classify each.

**RETURN** the final summary

## On Flow Error
Notify the operator and **STOP**
`);

    // The lint result array may also include a per-rule `status: "pass"`
    // entry when no violations are emitted; filter to just the violations
    // before asserting they're all errors.
    const y6Errors = results.filter(
      (result) => result.rule === "Y6" && result.status !== "pass",
    );
    expect(y6Errors.length).toBeGreaterThanOrEqual(1);
    expect(y6Errors.every((result) => result.status === "error")).toBe(true);
  });

  it("keeps concrete bindings out of source but rejects an unclear sending boundary", () => {
    const results = lint(`# Flow: support-review

> Review unread support emails.

## Trigger
Every weekday morning.

## What This Process Needs
- Access to the support inbox.
- The current approved support guidance.
- A way to ask Frank for approval.
- A place to keep the review log.

## Business Rules
- Simple replies can be sent.

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to approvals, recipients, external side effects, or final outputs.

### Notes
Use the source flow and run events to judge failures.

## Steps

### Review emails
Check the support inbox for unread emails.
Review risky replies before sending.
Write everything to the review log.

**RETURN** the final summary

## On Flow Error
Notify the operator and **STOP**
`);

    const c7 = results.filter(
      (result) => result.rule === "C7" && result.status !== "pass",
    );
    expect(c7).toHaveLength(1);
    expect(c7[0]?.status).toBe("error");
    expect(c7[0]?.message).toContain("automatic-send condition");
  });

  it("allows binding slots to remain as plain business needs", () => {
    const results = lint(`# Flow: support-review

> Review unread support emails.

## Trigger
Every weekday morning.

## What This Process Needs
- Access to the support inbox.
- The current approved support guidance.
- A way to ask Frank for approval.
- A place to keep the review log.

## Business Rules
- Simple replies can be sent in the same thread when they match approved guidance.

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to approvals, recipients, external side effects, or final outputs.

### Notes
Use the source flow and run events to judge failures.

## Steps

### Review emails
Check the support inbox for unread emails.
Ask Frank to approve risky replies before sending.
Write everything to the review log.

**RETURN** the final summary

## On Flow Error
Notify the operator and **STOP**
`);

    expect(results.find((result) => result.rule === "C7")?.status).toBe("pass");
  });

  it.each([
    "Send the approved reply.",
    "Simple replies can be sent automatically when they match approved guidance.",
    "Send email drafts only; do not send emails.",
  ])("allows an explicit sending safety boundary: %s", (businessRule) => {
    const results = lint(
      baseFlow(`${businessRule}

**RETURN** the final summary`),
    );
    const c7 = results.filter(
      (result) => result.rule === "C7" && result.status !== "pass",
    );

    expect(c7).toEqual([]);
  });

  it("does not mistake an arbitrary inbox address for a required source binding", () => {
    const results = lint(`# Flow: github-email-triage

> Summarise relevant GitHub notifications.

## Trigger
When a GitHub notification reaches Frank's main inbox.

## What This Process Needs
- Access to the connected me@example.com inbox.
- A way to notify Frank in his usual operator channel.

## Business Rules
- Do not reply to the source email or change its read state.

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to the inbox, notification recipient, or message handling.

### Notes
Preserve the source email.

## Steps

### Classify the notification
Classify the incoming notification and notify Frank when it is relevant.

**RETURN** the final summary

## On Flow Error
Notify the operator and **STOP**
`);

    expect(results.find((result) => result.rule === "C7")?.status).toBe("pass");
  });

  it("rejects readable trigger prose that mixes schedule and provider event modes", () => {
    const results = lint(`# Flow: support-review

> Review unread support emails.

## Trigger
Every weekday morning when a support review batch signal arrives.

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to approvals, recipients, external side effects, or final outputs.

### Notes
Use the source flow and run events to judge failures.

## Steps

### Review emails
Review the supplied support email batch.

**RETURN** the final summary

## On Flow Error
Notify the operator and **STOP**
`);

    const t8 = results.filter((result) => result.rule === "T8");
    expect(t8).toHaveLength(1);
    expect(t8[0]).toMatchObject({
      status: "error",
      message: expect.stringContaining("mixes trigger modes"),
    });
  });

  it("allows a clear provider event trigger in readable prose", () => {
    const results = lint(`# Flow: support-review

> Review unread support emails.

## Trigger
Run when a support review batch signal arrives.

## Healing
Runtime healing may repair generated-code defects only.

### Safe to fix
- Generated artifact bugs that preserve the business process.

### Warn operator
- Any change to approvals, recipients, external side effects, or final outputs.

### Notes
Use the source flow and run events to judge failures.

## Steps

### Review emails
Review the supplied support email batch.

**RETURN** the final summary

## On Flow Error
Notify the operator and **STOP**
`);

    expect(results.find((result) => result.rule === "T8")?.status).toBe("pass");
  });
});
