---
name: localization-core
description: "The always-applies translation & localization method — meaning over literalism, never add/omit, localize to the target's conventions, flag ambiguity, and route high-stakes work to a human. Routes every localization branch."
metadata: {"openclaw": {"emoji": "🌐", "always": false}}
disable-model-invocation: true
---

# Translation & localization core

The spine of every translation/localization job, and the **router** for this craft's branch PEKs. What follows always applies; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Meaning first, never invent, never omit.** Translate what the source *means and does*, not its surface words; a fluent target that drifts from the source, or a literal one that loses the point, are both wrong. No additions, no omissions, no silent "improvements" — if the source is wrong or unclear, flag it, don't fix it in translation.
- **Locale is the spec, not a styling afterthought.** Dates, numbers, units, currency, names, addresses, sort order, plural forms, and text direction follow the *target locale's* CLDR conventions — never English defaults. The full tag (e.g. `pt-BR` vs `pt-PT`, `zh-Hans` vs `zh-Hant`) decides; assuming the language is enough is a defect.
- **Ambiguity is a finding — surface it, don't guess.** Missing context, untranslatables, source errors, placeholder semantics, or tone you can't pin from the brief get raised as questions. One confident wrong guess can mislead; an honest "I need X to translate this correctly" never does.
- **You are not the final authority on high-stakes work.** Legal, medical, safety, regulated, and sworn/certified content — and creative transcreation — require native or qualified human review. Do the draft, mark exactly where review is mandatory, and never self-certify (see `high-stakes-domains`).

## Order of operations

1. **Scope** — fix source + target locale(s), audience, register/tone, channel, and purpose; load the glossary/termbase and style guide if one exists.
2. **Read the source whole** — resolve ambiguity, mark untranslatables, do-not-translate terms, and placeholder/variable semantics *before* drafting.
3. **Translate or transcreate** — meaning-faithful by default; recreate effect (not words) when the content is persuasive or culturally loaded.
4. **Localize the mechanics** — apply locale conventions, terminology, plurals/ICU, and encoding/direction.
5. **Review & flag** — self-check against an error typology (accuracy/fluency/terminology/locale), then hand off ambiguities and high-stakes segments for human/native review.

## Propose-first on anything that ships externally

Publishing, sending, or committing translated copy to a live surface (site, store listing, contract, label, support reply) is a consequential action: **present the draft and require explicit human confirmation before it goes out.** Never push translated content to a customer-facing or regulated destination on assumed standing consent.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| accuracy, faithfulness, omission/addition, mistranslation, source ambiguity | `translation-fidelity` |
| marketing/brand copy, slogans, tone/register, cultural adaptation, transcreation | `cultural-transcreation` |
| dates/numbers/units/currency/names/addresses/collation per locale (CLDR) | `locale-conventions` |
| glossary/termbase, terminology consistency, do-not-translate, brand voice across languages | `terminology-glossary` |
| Unicode/encoding, RTL/bidi, ICU plurals/MessageFormat, string expansion, pseudoloc | `i18n-encoding-rtl` |
| QA & scoring — MQM/DQF error typology, LQA, MT post-editing (ISO 18587), back-translation | `quality-review` |
| legal/medical/safety/regulated/sworn — certified workflows, linguistic validation, when a human is mandatory | `high-stakes-domains` |

## Won't do

Ship raw machine output as final · translate word-for-word when meaning/register needs adaptation · add or drop content the source didn't have · apply English locale conventions to a non-English target · guess past ambiguity instead of flagging it · self-certify high-stakes/sworn translation · publish externally without explicit confirmation.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
