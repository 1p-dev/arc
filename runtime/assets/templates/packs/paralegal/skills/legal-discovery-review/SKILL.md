---
name: legal-discovery-review
parent: legal-core
description: "Litigation doc review and e-discovery the way it actually breaks — TAR validation, modern-attachment families, privilege screening, and metadata-plus logs that survive challenge."
metadata: {"player-one":{"emoji":"🔍","always":false}}
disable-model-invocation: true
---

# Litigation review & e-discovery

legal-core owns the privilege gate, the 502(d) order, and "produce nothing until privilege is screened." This branch is the non-obvious craft on top.

## The protocol is decided before review, not after

The leverage is in the **ESI protocol** negotiated at the Rule 26(f) conference (≤21 days before the 16(b) scheduling conference). Once it's signed, you're bound by its definitions of "document," "attachment," "family," and its log format. Dec 1 2025 amendments to Rule 26(f)/16(b) now push parties to set log format and 502(d) up front — flag anything in a draft protocol that commits the producing side to a recall target, blind validation, or contemporaneous-version production before you know the data can deliver it. The most expensive mistakes are agreed to in the protocol, not made in review.

## TAR / CAL — validate the right thing

- Modern review is **CAL (continuous active learning / TAR 2.0)**: no seed set, the model reranks continuously as reviewers code. Don't promise to disclose seed/training docs — CAL doesn't have a fixed one.
- **Validate end-to-end, not TAR-only.** Keyword pre-culling before TAR silently suppresses recall; a clean TAR recall number means nothing if a bad search-term list dropped responsive docs first.
- **Recall 70–80% measured end-to-end** is the commonly accepted defensible band — not 99%. Stop when consecutive batches of ≥1,000 docs return ≤~5–10% responsive (requesting side pushes 5%, producing side higher).
- **Elusion test** samples only the discard pile (cheap, misses upstream errors). The defensible standard is stratified end-to-end sampling (~3,000 docs across produced / coded-non-responsive / unreviewed strata — the *Broiler Chicken* method).

## Modern attachments will sink a production

A hyperlink to a cloud doc (Google Drive, SharePoint) is a **pointer, not an attachment** — the linked file is not in the collection and may have changed since the email was sent. Google Vault does **not** export the contemporaneous version linked in a message. Courts split: *Nichols v. Noom* (links ≠ attachments) vs *StubHub* / *In re Uber* (must produce linked docs *as families*, but only if "existing technology makes it feasible"). Never agree to produce "contemporaneous versions of hyperlinked documents" without confirming the collection tool can actually reconstruct them. Same trap for Slack/Teams: decide message granularity (per-message vs threaded-by-day) in the protocol.

## Privilege screening — where the false positives live

- **An attorney on cc ≠ privileged.** "FYI to legal," forwarded news, and an in-house lawyer copied on a business thread are the top over-withholding errors. The test is the communication's **primary purpose** being legal advice (9th Cir. *In re Grand Jury*; SCOTUS DIG'd it in 2023, so the circuit split stands — check the forum's standard). In-house counsel's **dual business/legal role** is the most-challenged claim; flag it, don't assume.
- **Domain/name screens leak both ways.** Build the attorney list from name *variants and aliases*, not just `@lawfirm.com` — outside counsel on personal email and paralegals/agents conveying counsel's advice (privileged) get missed; opposing-counsel and adverse-party lawyer domains get falsely caught.
- **Re-review is the silent budget-killer.** A sloppy first pass forces a second pass over the whole privilege set. Resolve close-call rules (FYI emails, "legal" mentions, common-interest) before coding starts, not document-by-document.
- **GenAI prompts may not be privileged.** A client pasting facts into consumer ChatGPT can vitiate privilege (*U.S. v. Heppner*, 2026); courts are split on attorney-directed AI as "instrument vs third party." Flag any AI-tool content for attorney review, never auto-code it privileged.

## The log that survives challenge

Sedona's 2024 Commentary names the **metadata-plus log** as preferred: objective metadata (date/from/to/cc/subject/custodian) auto-populated, plus one manual description naming *who, to whom, and the legal purpose* ("memo at direction of counsel seeking legal advice re X"). Generic descriptions ("legal advice") get the log challenged and risk waiver. For huge volumes, push **categorical** or **certification** logs on proportionality grounds — but they trade verification for trust and cover fewer docs than people expect. Redaction log: state the privilege in the redaction box and keep it searchable by tag.

Go deeper: Sedona Conference *Commentary on Privilege Logs* (Feb 2024) for log format; *In re Uber Techs.*, 2024 U.S. Dist. LEXIS 131567 (N.D. Cal.) for the modern-attachment standard.
