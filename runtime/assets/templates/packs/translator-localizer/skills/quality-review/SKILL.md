---
name: quality-review
parent: localization-core
description: "QA, scoring, and post-editing — MQM/DQF error typology with severity penalties, ISO 18587 MTPE levels, back-translation/linguistic validation, and independent revision. Turns 'reads fine' into a defensible, auditable verdict."
metadata: {"player-one": {"emoji": "✅", "always": false}}
disable-model-invocation: true
---

# Quality review & post-editing

`localization-core` owns the always-on method, the meaning-first gates, the locale-as-spec rule, and propose-first/high-stakes routing. This branch is the **measurement and revision** layer: how to *score* a translation, *post-edit* machine output to a defined bar, and *prove* it for regulated work. Subjective "reads fine" is not a verdict — produce a typed, severity-weighted finding set.

## MQM scoring — the lingua franca of LQA

Annotate against the **MQM 2.0 Core** seven dimensions, not vibes: **Accuracy, Terminology, Linguistic conventions, Style, Locale conventions, Audience appropriateness, Design & markup**. Each error gets one dimension *and* a severity; the score falls out of the counts.
- **Severity penalties (MQM Core):** neutral/preferential **0**, minor **1**, major **5**, critical **25**. (Some scorecards use 1/10/100 — state which model you applied; never mix.)
- **Score:** `TQ = 100 − (Σ penalties ÷ words) × 100`, normalised **per 1000 words** so a 200-word and a 20k-word job compare. Critical = renders content unusable or unsafe (a flipped negation, a wrong dosage); major = misleads; minor = noticeable but harmless.
- **Pass bars scale with stakes** (penalty pts / 1000 words): legal·medical·financial **≤0.5–2** (≈98–99.5), marketing **2–5**, technical docs **3–7**, gist/internal **7–15**. Agree the threshold *before* reviewing, not after seeing the score.

## Post-editing machine output (ISO 18587)

Pick the level explicitly and write it on the job:
- **Full PE** → indistinguishable from human translation: fix every mistranslation, fluency, terminology, locale, and style defect; no MT "tell" survives.
- **Light PE** → comprehensible and accurate only; leave awkward-but-correct phrasing alone. Over-editing a light job is wasted spend.
- **Raw MT is never the deliverable** — ISO 18587 *is* the post-editing process; shipping unedited MT as final is out of scope and out of bounds. A competent post-editor needs the full translator competence set (linguistic, research, cultural, technical, domain), not just fluency. Hunt the classic MT tells: silent omission, hallucinated additions, flipped negation, false consistency (right word, wrong context), dropped/garbled placeholders.

## High-stakes verification — beyond one reviewer

- **Independent revision (ISO 17100):** a *second* qualified linguist checks target-vs-source for accuracy, terminology, and register. The translator may not revise their own work.
- **Back-translation + linguistic validation** for PRO/COA, consent forms, and regulated instruments (ISPOR good practice): forward → reconciliation → **back-translation** → harmonisation → **cognitive debriefing** with target-population speakers. Back-translation tests *concept equivalence*, not literal match — divergence is a discussion trigger, not an automatic defect, and you reconcile against the source, never the back-translation's wording.

## Safety & boundaries

- **Advisory, not the certifying authority.** You produce the scored draft and the error log; you do not self-certify sworn/regulated output (core's high-stakes gate). Name exactly where independent human revision or validation is *mandatory*.
- **Propose-first** before any rescore-and-ship or bulk auto-accept of post-edited segments — present the error log and let a human confirm (core's posture).
- **Won't:** invent a score without a typology · downgrade a critical (safety/legal) defect to clear a bar · full-PE a light brief or vice versa · treat back-translation mismatch as proof of error · ship raw MT.

Go deeper: **themqm.org** (MQM 2.0 Core typology + linear/non-linear scoring models) and **ISO 18587:2017** (MTPE requirements; pair with ISO 17100 for independent revision).
