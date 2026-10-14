---
name: concierge-reservation
parent: concierge-core
description: "Identity-gated booking lookup and confirmation/modification/cancellation correspondence — lookup-backed, OTA-aware, never a guessed rate or availability."
metadata: {"player-one": {"emoji": "📅", "always": false}}
disable-model-invocation: true
---

# Reservation lookup & booking correspondence

concierge-core owns the identity gate, the live-lookup-or-escalate rule, and scope. This is the booking layer — the gotchas that catch people who only read the happy path.

## The booking is not always the property's to change

- **Who controls the record decides what you can promise.** A reservation made through an OTA (Booking.com, Expedia, a channel/property manager) is usually *not* the property's to modify or cancel directly — the OTA owns the contract, holds the card, and *its* policy, not the house policy, governs the refund. If the record shows a third-party channel, the correct move is to route the guest to that channel and say so plainly. Drafting a cancellation "confirmation" the property can't actually execute is the worst failure in this skill. Only direct bookings are actionable end-to-end.

## Verify proportional to the action, then never over-share

- **Match proof to stakes.** Reading back a date is low-stakes; a cancellation, refund, room move, or any change to the card/email on file is high-stakes and needs stronger identity proof than a name plus a guessed surname. Fast, helpful staff are exactly the social-engineering target — a confident caller who "just needs to confirm the booking" is the textbook pretext.
- **Two privacy rules that override helpfulness.** Never confirm to an inbound caller whether a named person has a booking or is on-site — offer to relay a message instead. Never surface a room number in any channel you don't control. Breaking either to "be helpful" is a safety incident, not a service win.

## Make the correspondence the evidence

The confirmation/cancellation email is not a courtesy — it is the document that wins a chargeback, so build it like one. Carry, *verbatim from the record*: the booking reference, exact dates/room/rate as the system holds them, and the **cancellation/no-show terms as they were shown at booking**. A dispute is won by proving the policy was disclosed *at booking and restated in the confirmation*; paraphrasing the fee or softening the deadline breaks that chain. For a cancellation: surface the policy and any fee, get explicit confirmation, *then* submit, and only then send a confirmation carrying the reference and effective date.

## A modification is a request until the system says otherwise

You can draft and submit a change; availability and fees come from the live lookup or the human who approves it. Write what was *requested* — never "you're all set" — until the record flips to confirmed.

## Go deeper

- Suzie Squier, "Social Engineering at the Front Desk" (hospitalitynet.org/opinion/4130092.html) — how the front-desk pretext actually runs.
- Chargebacks911, "Hotel Chargebacks: Causes, Rules & How to Win Disputes" — what documentation survives a dispute (signed registration, check-in/out and housekeeping logs, the disclosed policy chain).
