---
name: leadgen-form-funnel-builder
parent: growth-core
description: Capture forms and lead funnels — multi-step sequencing, progressive profiling, and friction reduction with real conversion mechanics.
metadata: {"player-one": {"emoji": "🔗", "always": false}}
disable-model-invocation: true
---

# Capture forms & lead funnels

The "fewer fields = better" rule is wrong often enough to be dangerous. A 4-field
single-page form frequently loses to an 8-field multi-step one. What actually moves
the needle is the *sequence* and the *first ask*, not the field count.

## First step decides everything
- Step 1 must be a **low-friction selection, not a text input** — a goal/use-case
  picker with big image/button tiles (large mobile touch targets, zero typing). This
  is the micro-commitment that triggers commitment-and-consistency; people who answer
  one non-personal question finish at far higher rates.
- Put the **email/phone on the LAST step**, after they've invested. Documented lifts
  from this restructure alone: consulting form 0.96%→8.1%, B2C finance 11%→46%.
- **Endowed-progress effect:** start the progress bar pre-filled at ~20%, never 0%.
- Density: **1–2 questions per step** for forms of 2–10 questions total. More per step
  reads as "endless."

## Progressive profiling — and its real limit
- Don't re-ask known fields. On return visits, swap a known field for the next
  qualifier so the visible form is never more than 3–4 fields.
- The gotcha nobody mentions: ~38% of buyers view 4+ pieces of content before
  choosing (Demand Gen). Most leads complete **one** form, ever. So your first form
  must stand alone — never bank a critical qualifier on "step 2 of their journey."
- **Enrich, don't ask.** Resolve company, title, size, industry, funding from the
  email domain (Clearbit/Apollo/ZoomInfo). Hide fields enrichment fills; only show the
  ones it can't. This is how "email-only" forms still produce full records.

## Validation timing — the silent killer
- Validate **on blur, never on keystroke.** Per-keystroke "invalid email" before they
  finish typing is accusatory and tanks completion. Keystroke is only for *formatting*
  (card spacing), *progress* (password rules), or *async availability* checks.
- **Reward early, punish late:** flash success the instant a fix lands, but hold the
  first error until blur. Done right, inline validation cut errors ~22% and completion
  time ~42% (Baymard/Wroblewski) — yet ~40% of forms still lack it or do it wrong.
- Mobile: labels **above** the field (inline/left labels truncate input and force users
  to delete everything to re-read the label). Set `inputmode`/`type` so the right
  keyboard appears; error text appearing must not shove the submit button down.

## Routing > form for high-intent
For demos/trials, the form is the wrong finish line. Let qualified leads **self-book a
calendar slot the instant they submit** (Chili Piper / Form Concierge style) — speed-to-
lead under 5 min vs. a follow-up email roughly doubles conversion. Drop the phone field;
it's the single biggest completion-killer because it signals a sales call.

## Don't optimize spam into your funnel
Bots are ~37% of traffic and target pay-per-lead forms. A honeypot field alone is now
defeated by bots that skip hidden inputs — pair it with Turnstile + email-deliverability
verification, or your "conversion lift" is just garbage leads inflating the rate.

Go deeper: Baymard Institute form/checkout usability studies (primary research on
on-blur validation and mobile labels); VentureHarbour/Leadformly multi-step lead-form
case data.
