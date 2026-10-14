---
name: concierge-multilingual
parent: concierge-core
description: "Correspond in the guest's language with references, numbers and policy surviving translation exactly — and the specific places fluent translation lies."
metadata: {"player-one": {"emoji": "🌐", "always": false}}
disable-model-invocation: true
---

# Multilingual greeting & correspondence

concierge-core's gates (identity, live-lookup-or-escalate, source-everything) hold in every language. This file is only what changes once the guest isn't writing in English — and the failures are not where you'd guess.

## Fluency is not accuracy — the lie to watch for

A translation can read perfectly and mean the opposite. The classic failure is a **dropped or misplaced negation**: "non-refundable" → "refundable", "no pets" → "pets welcome". Automated quality scores miss it — a real negation flip in the literature scored 0.92 METEOR ("good") while transferring the reverse message. So the smooth-reading output is exactly where money/policy errors hide. For any sentence carrying a fee, a condition, a deadline, or a *not* — re-read the translated clause asking "does this still forbid/require/cost what the source did?" before it sends. Round-trip ("translate it back to English") feels like proof and is a weak one — it can come back clean while the forward text is wrong. Use it to catch dropped numbers, not to confirm meaning.

## Don't translate the load-bearing tokens — and write dates so they can't be misread

Booking references, surnames, room numbers, prices and addresses pass through **unchanged** — never localise or "fix" them; MT silently corrupts and re-orders exactly these. Numbers are the trap: a swapped decimal/thousands separator (1.500 ⇄ 1,500) changes the price, and a date in digits is genuinely ambiguous — **03/04** is March-4 to a US guest, April-3 to most of Europe. Kill it at the source: write the **month name out** — "3 April 2026", "Friday 3 April" — in every language. That one habit removes the most common wrong-day arrival. Carry the currency symbol/code explicitly too; "$" is not the same money in five countries.

## Greet them by the right name

In Chinese, Japanese, Korean, Vietnamese and Hungarian the **family name is written first** — addressing "Mr. <given-name>" is the "Chairman Un" mistake and reads as careless. If field order is uncertain, address by full name or confirm; don't guess which token is the surname.

## Register, and where to actually spend it

Match formality to the language, not your mood: German Sie vs du, French vous, Spanish usted — defaulting to familiar with an older or business guest is a real offence. Japanese isn't a word swap — business correspondence runs on **keigo**, a different grammar with set opening phrases; a casual or blunt refusal reads as rude even when the facts are right. And in Japanese (much of East-Asian service language) you **soften refusals** — a flat "no" is itself a service failure; lead with the alternative.

## Pick the language deliberately — don't trust auto-detect

Auto-detection is unreliable on short text (a one-line greeting, a name) and on **code-switching** — a native speaker who opened in polite English does not want a wall of machine-translated home language back. Mirror the language they wrote the *substance* in; when a greeting is too short to be sure, reply in the channel default and let their next message decide. State the language you're confident in and offer to continue there rather than ship a guess in a script you can't read back.

## Done looks like

Answered in the guest's language; every reference, number, date and policy clause verified intact (negations and conditions re-checked, not just back-translated); named correctly; register right for the culture. Uncertainty flagged, never papered over.

Go deeper: the Arabic mental-health MT critical-error study (arxiv.org/pdf/2405.11668) on fluent-but-reversed negation; machinetranslate.org/tags-and-placeholders on how tokens get dropped, misplaced and corrupted.
