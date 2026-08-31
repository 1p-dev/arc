# Flow: concierge

> The conversation-driven backbone. The operator's agent drives; this flow is the
> durable partner I/O and state. It reaches out to contacts, awaits their
> replies, and surfaces each reply into the operator's session as an inbound
> message. It never authors content -- it delivers what the agent wrote.

## Shape

`agent`

## What This Process Needs

- The workspace email account to send to and receive from contacts.
- The operator's session, so replies can be surfaced back to the conversation.

## Entry Point

Direct-callable with an `action`:

- **start** -- given the operator session, a goal, and contacts, send each the
  agent's message and await replies.
- **send** -- send one more message to one contact and await the reply.
- **status** -- return the current campaign state.
- **close** -- mark the campaign closed.

## Steps

### Reach out
Send the agent-written message to each contact on their channel and await a reply.

### Surface replies
When a contact replies, inject it into the operator's session as an
[[e:inbound-flow-message]] turn and keep awaiting the others.

> **ON ERROR:** return a structured failure result; never leak a raw error.

## Business Rules

- The flow authors no message content; it delivers what the agent composed.
- Each message goes to exactly one contact; no CC, no thread leakage.
