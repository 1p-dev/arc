import { describe, expect, it } from "vitest";
import { parseFlow } from "../../flowdown/lib/parser.js";
import { runPass1 } from "../../flowdown/lib/pass1.js";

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

  it("rejects source that leaves compile-blocking external details vague", () => {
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
- Simple replies can be sent automatically when they match approved guidance.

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

    const c7 = results.filter((result) => result.rule === "C7");
    expect(c7.length).toBeGreaterThanOrEqual(4);
    expect(c7.every((result) => result.status === "error")).toBe(true);
  });

  it("allows compile-critical details as plain business needs or hints", () => {
    const results = lint(`# Flow: support-review

> Review unread support emails.

## Trigger
Every weekday morning.

## What This Process Needs
- Access to the connected support@example.com mailbox.
- Approved support guidance stored in the workspace support manual.
- An in-app operator approval prompt for risky messages.
- A review log saved to a workspace file.

## Business Rules
- Simple replies can be sent through the connected mailbox in the same thread when they match approved guidance.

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
