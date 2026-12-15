# Flow catalogue

Ten worked, lint-clean Flowdown examples covering everyday office and personal automation. They exist so operators and users have realistic starting points to copy and adapt, and so the platform has a stable set of `FLOW.md` files to test authoring, linting, and compiling against.

Everything here is a readable `FLOW.md` describing **what** a process does in plain business English. No code, no credentials, and no personal information: people are addressed as the operator, a role, a team, or a typed contact argument, never by name or address. Wiring real mailboxes, calendars, and contacts happens at setup time, not in these files.

## The flows

| Flow | Shape | Started by | What it does | Memory / knowledge base |
|---|---|---|---|---|
| [expense-approval](expense-approval/FLOW.md) | Approval | Email to the expenses inbox | Reads a claim, auto-approves small ones, asks the operator about large or unusual ones, emails the decision. | Reads the expense policy from the finance knowledge base; remembers recent decisions for consistency. |
| [leave-request-approval](leave-request-approval/FLOW.md) | Approval + calendar | Email to the leave inbox | Checks the leave policy and team calendar, auto-approves in-policy requests, asks the manager about the rest, books approved leave. | Reads the leave policy from the HR knowledge base; remembers recently approved leave. |
| [invoice-chaser](invoice-chaser/FLOW.md) | Scheduled batch + approval | Cron (weekday mornings) | Finds overdue invoices, sends polite reminders for routine ones, asks the operator before chasing large or sensitive accounts, digests to finance. | Reads the collections playbook; remembers which invoices were chased this cycle so none is double-chased. |
| [new-starter-onboarding](new-starter-onboarding/FLOW.md) | Fanout / quorum | Direct call (HR) | Asks IT, facilities, and payroll at once, chases stragglers, tells the manager when all confirm. | Reads the onboarding checklist; remembers which teams have confirmed so none is re-asked. |
| [website-lead-router](website-lead-router/FLOW.md) | Webhook | Contact-form POST | Scores each enquiry hot/warm/cold, sends hot leads to sales, files the rest in the CRM. | Reads qualification rules from the sales knowledge base; remembers people seen recently to spot repeats. |
| [daily-standup-digest](daily-standup-digest/FLOW.md) | Scheduled fanout / collect | Cron (weekday mornings) | Asks each team member for an update, collects replies, posts one digest at the cut-off. | Remembers yesterday's blockers to follow up, and who has replied today. |
| [incident-oncall-escalation](incident-oncall-escalation/FLOW.md) | Webhook + race (first ack wins) | Monitoring alert POST | Pages on-call responders together, acts on the first to acknowledge, escalates to the operator if nobody answers. | Reads the runbook from the operations knowledge base; remembers recent incidents and what was paged. |
| [contract-signoff-chase](contract-signoff-chase/FLOW.md) | Callback + reminders | Direct call (operator) | Sends a document for signature, waits for the signed callback, sends reminders up to a limit, reports the outcome. | Remembers how many reminders have been sent so the limit is respected across the wait. |
| [support-inbox-autoresponder](support-inbox-autoresponder/FLOW.md) | Email triage | Email to the support inbox | Classifies each message, answers common questions from the knowledge base when confident, drafts uncertain ones for review, escalates the rest. | The support knowledge base is the source of answers; remembers past answers for consistency. |
| [catering-quote-estimator](catering-quote-estimator/FLOW.md) | Direct-callable building block | Direct call (another flow or operator) | Returns a deterministic catering quote from headcount, menu tier, distance, and date. | None by design: a pure, side-effect-free calculation. |

## Test surfaces these exercise

Between them the flows cover the trigger and integration surfaces worth testing:

- **Triggers:** inbound email (4), cron schedule (2), inbound webhook (2), direct entry-point call (3). Several are callable as well as triggered.
- **External systems** (good candidates for fake test services): an accounts/invoicing system, a team calendar, a CRM, an e-signature service with a signed callback, and a monitoring source that posts alerts.
- **Human-in-the-loop:** operator/manager approval with timeouts, first-acknowledgement races, and multi-party fanout with quorum.
- **Knowledge bases and memory:** policy and playbook lookups, and remembered state carried across reply boundaries.

## Linting

Each `FLOW.md` passes the local structural linter cleanly:

```bash
node runtime/assets/flowdown/runtime/cli/flowdown.mjs lint runtime/assets/flow-catalogue/<flow-name>/FLOW.md
```

The local CLI runs pass 1 (structure, references, error coverage, logic, style). The semantic pass 2 (an LLM check for description fidelity, contact usage, ambiguity, and extractable instructional content) runs in the gateway at compile time; these flows are written to satisfy it as well.

These are **source files only**. To turn one into something that runs, compile it through the normal Flowdown path (see the `flow-router` and `flowdown-compile` skills).
