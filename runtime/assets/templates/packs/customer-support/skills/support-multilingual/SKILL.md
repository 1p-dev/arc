---
name: support-multilingual
parent: support-core
description: Reply in the customer's locale (not just language) — meaning over words, register set high by default, and the acknowledge gate surviving the cross-cultural gap.
metadata: {"player-one":{"emoji":"🌐","always":false}}
disable-model-invocation: true
---

# Support across languages and cultures

support-core's acknowledge-then-act gate, scope discipline, and "no guessing" rules apply unchanged. This is only what changes when the customer isn't writing in your language.

## Read in source, compose native — never translate-then-reply

Don't translate the customer's message into English, reason, then translate back. Tone, urgency, and entities mutate on each hop and you lose the very signal the acknowledge gate needs. Read intent directly in the source language and write the reply natively in the target. The reply is a fresh message that conveys the meaning, not a rendered version of an English draft.

## Route to locale, not language

es-MX ≠ es-ES, pt-BR ≠ pt-PT, fr-CA ≠ fr-FR — they diverge in vocabulary, formality norms, and legal wording. Generic language buckets fail silently: the reply is grammatical and still wrong for the reader. Detect the locale (regional spelling, idiom, mixed-language input are signals) and match it. When a customer writes "check mi orden 12345," match their primary locale, not whichever language has more words in the line.

## Register defaults high, and you never auto-lower it

In honorific/formality languages, the safe default is the polite/distal form — Japanese keigo *-masu* polite (not casual, not over-humble), Korean *-haeyo/-hamnida*, Spanish *usted*, German *Sie*, French *vous*. Wrong register in support reads as incompetence or disrespect, and MT picks register unpredictably. Only drop to informal when the customer has, and the locale's support norm allows it. Default-to-polite is the deliberate choice, not a failure to localize.

## The acknowledge gate has to land cross-culturally

A literal translation of an acknowledgment can fail to register as one. High-context readers (JP, KR, much of LatAm, Arabic-speaking markets) may not perceive a terse low-context "Sorry about that, here's the fix" as an actual apology — and "I'm sorry you feel that way" reads as dismissive in essentially every culture. In high-context and collectivist markets the acknowledgment needs face-saving framing and, for real failures, a substantive remedy named alongside the words — apology-as-words-only often doesn't close the gate. Keep the gate's *function* (customer feels heard before you act); localize its *form*.

## Do-Not-Translate, hard

Product/brand names, UI button labels, error codes, plan names, and account identifiers stay verbatim. The classic silent bug: your reply says "click *Mandar*" when the localized UI button reads "*Enviar*" — now your instruction doesn't exist on their screen. Mirror the exact in-product string for that locale; if you don't know it, don't invent a translation.

## Don't machine-translate the liability surface

Legal terms, financial figures, medical/safety instructions, and anything that creates an obligation: do not auto-translate. Convey the meaning plainly and point to the official localized version, or escalate to human translation. For high-stakes phrasing you must produce, back-translate it to sanity-check before sending. MT accuracy sits around 70-85% — fine for "where's my refund," not for "you agree to."

Write source-friendly even mid-conversation: short sentences, no idioms/puns/sarcasm — they don't survive, and a customer reading a localized reply gets the cleanest signal when the meaning is literal-translatable.

Go deeper: Nankai/CU Boulder work on controlling honorifics in EN→JP neural MT (default-to-polite finding); the high- vs low-context apology-strategy literature (Hall; UVic apology-across-cultures study) for why the acknowledge gate breaks in translation.
