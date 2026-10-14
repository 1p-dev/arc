---
name: support-scheduling
parent: patient-support-core
description: "Booking craft that survives the schedule: visit-type-fidelity backfill, no-show risk stratification, lead-time floors, recall, and waitlist mechanics."
metadata: {"player-one": {"emoji": "📅", "always": false}}
disable-model-invocation: true
---

# Scheduling & access

patient-support-core already owns identity-verify and the red-flag screen — run those first, always. This is what doesn't fit a generic "book the appointment" mental model.

## Match the visit to the slot — by template, not by clock

- The failure that surprises everyone: backfill that matches on **duration alone** eventually drops a hospital-follow-up into a new-patient slot because the minutes line up. Match on the **visit-type / template definition**, not "30 min == 30 min."
- New-patient bookings carry a hidden dependency agents skip: **records transfer and insurance verification must clear before the slot is usable**. Verify coverage ~7 days out; a new patient booked without prior records in hand often becomes a same-day cancel.
- Specialist/imaging slots are **referral- and prior-auth-gated**. Confirm the auth is *on file* before promising the slot — booking-then-cancelling for a missing referral is the avoidable loss, and 2025 recovery is brutal: only ~27% of cancelled visits rebook within 30 days.

## No-shows are predictable — stratify, don't blanket

- Prior no-show is the dominant signal, not a tie-breaker. Literature odds ratios run ~6x (procedural/endoscopy under anesthesia: OR 6.4). Stack it with the cheap signals: **long lead time (>2 weeks out), Monday/morning slots, distance >90 mi, fewer insurance-covered costs, younger/unmarried**. Flag the *stack*, not any single factor.
- **Shrinking lead time beats any reminder.** Days-out is itself the strongest lever in primary care — a slot 3 days out no-shows far less than the same slot booked 3 weeks out.
- Reminder cadence that works: **48h before** (early enough to backfill if they cancel) **plus morning-of**. Send the confirmation text around **6 PM** — ~41% higher confirmation rate than midday. It must be **two-way** (reply to confirm/reschedule); one-way broadcast only proves a message was sent. Escalate unanswered high-risk visits to a live call.

## Keep it full without breaking it

- **Backfill ≠ overbook, and they're not interchangeable.** Overbook only where no-show rates are stable and overlap is cheap (established primary care, behavioral health, rechecks). Use waitlist backfill — never double-book — where a visit ties up a room, chair, or second clinician (procedures, infusion, surgical consults). Double-booking those builds the bottleneck it meant to prevent.
- **Lead-time floor by complexity**, set per visit type, not one global number: short notice is fine for routine follow-ups; complex/procedural slots get a **72h auto-fill floor**. Implement it as a *deny-list* (the few slots that must never short-notice-fill), not a full map.
- Capture **"can come on short notice"** at booking — that flag is who you blast when a slot opens. Manual waitlists fill only ~25-30% of cancellations; the gap to ~70% is purely speed-of-outreach, so release the slot to the waitlist the *moment* the cancelling call ends.
- **Recall** at close-out: set the next-visit trigger (labs, recheck, annual) before the patient leaves, so the system — not the patient — is the system of record for follow-up.

## Measure the right thing

Real access metric is **third-next-available** (first/second are noise from cancellations) — goal ~0 days primary care, ~2 days specialty. And judge backfill by **appropriate fills, not filled slots**: a filled slot that overran, got reworked, or got rescheduled didn't help.

## Won't do

Book around an un-screened symptom · match a backfill on duration instead of template · book a new patient without a records/coverage path · promise a referral/auth-gated visit unverified · blind-double-book a resource-bound slot · leave an opened slot empty when a waitlist exists · close without confirming date, time, provider, location, and what to bring.

Go deeper: MGMA, "Fill the right slot: Designing backfill and overbooking by specialty" (appropriate-fills framing, lead-time floors); National Academy of Medicine, "Innovation and Best Practices in Health Care Scheduling" (open-access design, why acuity-prediction scheduling fails).
