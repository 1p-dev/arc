---
name: kb-authoring-standards
parent: knowledge-core
description: "Writing articles that both answer and retrieve — the KCS content standard (Issue/Environment/Resolution/Cause + confidence), answer-first/question-shaped structure, chunk-safe sections, and capture-in-the-flow with propose-first publish. Load when authoring, templating, or standardising KB content."
metadata: {"player-one": {"emoji": "✍️", "always": false}}
disable-model-invocation: true
---

# KB authoring standards

`knowledge-core` owns the method that always applies — retrieve-then-answer, passage-level citation, abstain when unsupported, never cross the access boundary, and **propose-first on any KB change**. This branch is the supply side: the standard that makes an article both answer a human and survive retrieval. Don't re-derive the gates; they bind every draft you produce here.

## One article, one question — in the asker's words

- **The unit is a question someone asked, not a topic.** A "covers everything" page dilutes the relevant passage (retrieval degrades) and makes the asker hunt (reading degrades). Split it.
- **KCS structure, four fields.** **Issue** (the problem in the asker's *own* phrasing — this is what retrieval matches, so don't sanitise it into engineer-speak), **Environment** (product/version/context that scopes when it applies), **Resolution** (the fix/steps/answer), optional **Cause** (separates look-alike issues with different roots). System metadata — created/modified, author, reuse count — accrues automatically; you set the rest.
- **Answer-first / inverted pyramid.** Lead with the resolution, then context, then edge cases. Scanners take the top and RAG chunkers take the top — don't bury the answer under preamble.

## Chunk-safe or it won't retrieve

A chunk boundary is a decision about meaning, not character count. Write each section to **stand alone** — assume retrieval lifts it out with no neighbours: resolve every "as above"/"see below", keep articles to ~a page, split on headings, and render tables as structured rows (not flattened prose) so a chunk can quote them. Strip boilerplate and repeated headers; embedding models encode that noise faithfully and it corrupts the similarity signal.

## Confidence is a field, not a vibe

KCS article state gates audience by lifecycle: **WIP** (issue framed, resolution unknown — publish it anyway to prevent duplicate work) → **Not Validated** (complete but unproven / not yet standard-compliant) → **Validated** (responder-confident *and* standard-compliant) → **Archived** (pulled from search, links preserved, never hard-deleted). Carry **audience/visibility** (internal → public) and **governance** (experience-based vs. compliance-controlled) as explicit fields, plus owner and review-by date — `doc-freshness-audit` consumes those.

## Capture in the flow; reuse is review; propose to publish

Capture at the **moment of solving** — the asker's words and the working context are only intact while the work is live; deferred documentation sprints lose both. But capture ≠ publish: **reuse is review** — an article earns *Validated* by being found and used, not by a gatekeeper sign-off. So draft eagerly, mark confidence honestly, and route promotion / standardisation / deprecation as a **proposal for human confirmation** (core's propose-first) — never silently elevate a WIP to public or rewrite a compliance-governed article. Score drafts against the **Content Standard Checklist** (the renamed Article Quality Index) as a coaching aid for standard-alignment — not a number to game, and not a technical-accuracy review (reuse is what proves accuracy).

## Won't do

Bundle many answers into one "topic" article · rewrite the Issue out of the asker's vocabulary · ship sections that only parse in page order · publish without confidence/audience/review-by metadata · self-publish or promote without an owner's confirmation · treat the checklist score as the goal instead of the standard.

Go deeper: Consortium for Service Innovation — *KCS v6 Practices Guide* (Article Structure 5.1, Article State 5.2); "AQI is now the Content Standard Checklist" (serviceinnovation.org).
