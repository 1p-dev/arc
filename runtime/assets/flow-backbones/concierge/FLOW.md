# Flow: concierge

> The conversation-driven backbone. The operator's agent drives; this flow is the
> durable partner I/O and state. It reaches out to contacts, awaits their
> replies, and surfaces each reply into the operator's session as an inbound
> message. It never authors content -- it delivers what the agent wrote.

## Shape

`agent`

## Description

Reach the people a campaign is about, one at a time, and bring what they say
back to the person running it.

The operator's agent decides who to contact and writes every word. This flow
carries those messages out on each contact's own channel, waits for the
replies, and puts each reply back into the operator's session as it arrives.
It holds the campaign's state across calls and restarts, so a conversation
survives a gap of days.

## What This Process Needs

- The workspace email account to send to and receive from contacts.
- The operator's session, so replies can be surfaced back to the conversation.

## Entry Point

- `action` (string, required) -- which call this is: `start`, `send`, `status` or `close`.
- `campaignRef` (string) -- the campaign to act on; `start` opens one when this is absent.
- `operatorSessionKey` (string) -- `start`: the session each reply is surfaced into.
- `contacts` (array) -- `start`: who to reach out to, one entry per person.
- `contact` (object) -- `send`: the single person this message goes to.
- `message` (string) -- `start` and `send`: the text the agent wrote.
- `subject` (string) -- the subject to send under, and to correlate replies by.

`start` sends the agent's message to every contact and awaits their replies.
`send` sends one more message to one contact and awaits that reply. `status`
returns the current campaign state. `close` marks the campaign closed.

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
