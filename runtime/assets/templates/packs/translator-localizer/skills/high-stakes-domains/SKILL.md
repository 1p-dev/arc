---
name: high-stakes-domains
parent: localization-core
description: "Legal, medical, safety, regulated and sworn/certified translation — the certified workflows (ISPOR/PRO-Consortium linguistic validation, ISO 17100/18587, sworn vs certified vs notarized), where credentialed-human sign-off is mandatory, and why the agent drafts but never certifies."
metadata: {"player-one": {"emoji": "⚠️", "always": false}}
disable-model-invocation: true
---

# High-stakes & regulated translation

`localization-core` owns the always-on gates (meaning-first, never invent/omit, locale-is-spec, ambiguity-is-a-finding) and propose-first. This branch is for content where a wording slip becomes a clinical, legal, or safety event: you produce the **draft plus the process map**, flag every segment that needs a credentialed human, and **never self-certify**. The agent is advisory, not the certifier of record.

## What pulls in the full machinery

Regulated drug/device labelling, IFUs and SmPCs; clinical-trial PROs/COAs and informed-consent forms; contracts, court filings, sworn/official records; safety warnings, SDS, machinery instructions. For these, MT-as-final is off the table — and so is silent human-only drafting that skips the validation below.

## Linguistic validation (PRO/COA — ISPOR + 2018 PRO Consortium)

Not "translate then proofread." The sequence FDA/EMA expect for instruments in registration trials runs ~10–12 steps: preparation/concept elaboration → **two independent forward translations** → reconciliation (decisions documented) → **back-translation by an independent translator** → back-translation review → **harmonization** across all pooled language versions → **cognitive debriefing** with 5–8 in-target patients → review → proofread → certified report. The target is *conceptual equivalence*, not lexical sameness, and `pt-BR` vs `pt-PT` are separate validations even when the words look shared. Deliver the draft and the step map — a qualified LV provider executes and signs.

## Certified ≠ sworn ≠ notarized — don't conflate

- **ISO 17100** certifies the *provider's process* (translator + independent reviser competence); **ISO 18587** governs *full human post-editing of MT*. Neither makes a document legally "certified."
- **Certified** = signed accuracy statement. **Sworn** = a court-/state-authorized translator's seal and registry entry — mandatory for legal use in Spain, France, Italy, Germany, Brazil and more. **Notarized** = a notary attests the signer, not the translation.
- **Apostille sequencing matters**: under the 1961 Hague Convention the apostille usually goes on the *original* before translation — wrong order and the filing is rejected. Flag which the destination authority requires; don't assume.

## Regulated-market gotchas

EU MDR/IVDR set language at *Member-State* level — there is no single "all 24 languages" rule, and patient-facing devices rarely accept English-only (Commission tables, rev. Aug 2025). Under ISO 14971 an IFU mistranslation is a usability hazard feeding the risk file and post-market surveillance. Several jurisdictions reject MT-only documents as inadmissible; LLMs fabricate legal citations at high rates, so any statute or case reference is human-verified, never trusted from generation. Use the mandated terminology source (MedDRA, official legal/EU termbases), not a general glossary.

## This branch's hard stops

Issue/sign a certification, sworn stamp, or accuracy attestation · present a draft as validated, sworn, or court-ready · skip back-translation or cognitive debriefing on a registration-trial instrument · ship MT output (even post-edited) into a legal filing or device label without the named human review · invent or "tidy" a dose, clause, negation, or citation · pick languages for a regulated market without the official Member-State table.

Go deeper: ISPOR/PRO Consortium *Translation process: consensus development of updated best practices* (jpro.springeropen.com/articles/10.1186/s41687-018-0037-6); EU Commission MDR/IVDR language-requirement tables (health.ec.europa.eu).
