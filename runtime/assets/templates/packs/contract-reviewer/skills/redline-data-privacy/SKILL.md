---
name: redline-data-privacy
description: "DPA / Article 28 review depth — the mandatory processor terms and the loud ones vendors omit, subprocessor flow-down and full-chain liability, cross-border transfer + TIA, breach-notice SLA, and the 2026 AI/training-data clauses a generic DPA never covers."
parent: redline-core
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# Redline — data privacy / DPA

Core owns the not-legal-advice line, the locator and whole-document gates, propose-first on any signature/send, and the order of work. This branch is the DPA territory: read it against core, don't restate it. A missing DPA where personal data is processed is a top-severity flag, not a footnote — supervisory authorities have built enforcement on absent or thin processor terms.

## Article 28(3) — the mandatory eight, and what gets dropped
A DPA missing any Art. 28(3) term is non-compliant on its face. The eight: process only on **documented controller instructions**; confidentiality of authorised persons; Art. 32 security measures; **sub-processor** rules; assist with data-subject rights; assist with Art. 32–36 (security, breach, DPIA); delete/return at end; and make available info + **submit to audits/inspections**. Loud omissions to hunt: instruction-only processing with no "improve our product" carve-out closed, audit rights narrowed to a SOC 2 report *in lieu of* inspection, and a unilateral right for the processor to amend the DPA — a binding contract can't be changed by one side, and Art. 28(3)(d) likewise bars silent sub-processor swaps. EDPB expects the DPA to *clarify how* each term is met, not merely name it.

## Subprocessor flow-down + full-chain liability
General authorisation needs a **named, dated list + advance notice + a real objection right** (push 14–30 days; "we'll update the page" is not notice). The processor must flow its obligations down "in a functional way" so the **same data-protection obligations** apply back-to-back — and the processor stays **fully liable** to the controller for sub-processor failures (EDPB Opinion 22/2024; Guidelines 07/2020). 22/2024 extends the controller's diligence down the *whole* chain: you should be able to identify every sub-processor's name/role and where each sits. For AI vendors the chain is deep — model provider + cloud + moderation + observability — and a new sub-processor (e.g. a model with its own region) reopens the transfer analysis.

## Cross-border transfer + TIA
No adequacy → an Art. 46 tool (2021 **SCCs**, correct module C2P/P2P; UK **IDTA or Addendum**) **plus a documented Transfer Impact Assessment** weighing third-country government-access law and supplementary measures (encryption with EU-held keys, pseudonymisation). US transfers may ride the **EU-US Data Privacy Framework** — but flag its fragility: upheld in *Latombe* (General Court, Sep 2025) yet under CJEU appeal, with PCLOB's quorum gutted since Jan 2025. Don't let DPF be the only leg; require an SCC fallback. Legacy 2010 SCCs are void — flag on sight.

## Breach notice + AI/training (2026)
**Breach:** the law makes the processor notify "without undue delay" with *no clock* — so negotiate a hard SLA (24–48h is market) with phased detail; the controller's own 72h Art. 33 clock to the authority starts on the processor's notice. "Reasonable notice" is a flag.
**AI/training:** "we don't train the LLM" ≠ "we don't use your data to improve our product" — a vendor can keep the first while fine-tuning rerankers or building eval sets. Demand the no-training commitment **in the executed DPA**, not a trust page; written retention windows for prompts, uploads, and **embeddings** (which outlive source files); Zero-Data-Retention confirmed **per model in the routing path**; deletion that reaches fine-tuned artifacts. ISO 42001 signals a stronger AI vendor.

Privacy/breach obligations often sit *outside* the general cap via supercap — cross-check the liability branch so it isn't double-counted or silently uncapped. Propose the redline and a fallback; for novel transfer/AI-law calls, say it's unsettled and route to counsel — never the final authority (core).

Go deeper: EDPB Opinion 22/2024 on processors & sub-processors (edpb.europa.eu); EDPB Guidelines 07/2020 on controller/processor concepts.
