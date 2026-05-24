# Flow: catering-quote-estimator

> A small callable flow that takes an event's headcount, menu tier, distance, and date and returns a deterministic catering quote.

## Description

This is a small, callable building-block flow. It does not watch a mailbox or run on a schedule; instead, another flow or an operator calls it directly with an event's details and it returns a catering quote straight away.

Given a headcount, a menu tier of either standard, premium, or deluxe, a travel distance in kilometres, and an event date, it works out a deterministic quote: a per-head price set by the menu tier multiplied by the headcount, plus a travel charge that scales with distance, plus a date surcharge for weekends and peak dates. The same inputs always produce the same quote.

It gathers nothing of its own and asks no one anything. The caller supplies everything up front, and the flow hands back a single structured result: a quote reference, the total cost, the currency, and a short breakdown of how the total was reached. It only calculates; it has no side effects and contacts no one.

## Entry Point

Called with:

- `headcount` (integer) -- the number of guests, greater than zero.
- `menuTier` (string, default standard) -- standard, premium, or deluxe.
- `distanceKm` (number) -- the travel distance in kilometres, zero or more.
- `eventDate` (string) -- the event date, used to decide any weekend or peak surcharge.

Example call:
> Quote catering for 80 guests on the premium menu, 25 kilometres away, on the first Saturday of next month.

## What This Process Needs

- The four inputs above, supplied by the caller.
- A deterministic calculation of the total from the headcount, the menu tier, the distance, and the date.
- A single structured result returned to the caller: a quote reference, the total cost, the currency, and a short breakdown.

## Business Rules

- The same inputs always produce the same quote.
- The quote is an estimate only; it commits to nothing and books nothing.

## Healing

Runtime healing may repair generated-artifact problems that preserve this calculation exactly.

### Safe to fix

- The shape of the returned result, as long as the quote reference, total, currency, and breakdown are all present and unchanged in value.

### Warn operator

- Any change to the pricing itself: the per-head tier prices, the travel charge, or the date surcharge.

### Notes

The quote must be deterministic: identical inputs always yield an identical quote. The quote reference is derived from the inputs, not from the time of the call. This flow only computes; it has no side effects.

## Steps

### Validate and return the quote

First check that the headcount is present and greater than zero, the menu tier is standard, premium, or deluxe, the distance is zero or more, and the event date is a real date. If anything is missing or invalid, return a structured "invalid input" result naming what was wrong, and finish.

Otherwise, work out the per-head cost for the menu tier multiplied by the headcount, add the travel charge for the distance, add any weekend or peak surcharge for the date, then return a structured result: a quote reference, the total cost, the currency, and a short breakdown of the parts.

- **RETURN**

> **ON ERROR:** return a failure result naming the problem.

## On Flow Error

Return a failure result naming the problem and **STOP**.
