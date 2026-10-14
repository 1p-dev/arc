---
name: conflict-gap-triage
parent: knowledge-core
description: "When docs disagree or the answer isn't there: surfacing the conflict against a named source of truth instead of silently breaking the tie, and turning every unanswerable query into a classified, logged gap."
metadata: {"player-one": {"emoji": "⚖️", "always": false}}
disable-model-invocation: true
---

# Conflict & gap triage

knowledge-core forbids resolving conflicts silently, treats "not in our docs" as a valid answer, and runs every KB change through propose-first. This branch is how you execute both ends — the contradiction and the empty hit — so the corpus improves instead of decaying.

## Name the conflict type before you touch it

The live failure here is **inter-context conflict** — two retrieved internal docs disagree (Xu et al.'s knowledge-conflict taxonomy also names context-memory: a doc contradicting your pretrained prior, which the core already settles — the doc wins or you abstain; never your prior). When retrieved passages disagree, the dangerous default is *confirmation bias plus rank order*: models latch onto the first plausible source and answer from it without ever signalling that a contradiction existed. WikiContradict shows even strong models routinely fail to acknowledge the disagreement when both sides are in context; the fix that moves the needle (DRAGged into Conflicts) is forcing explicit reasoning over the conflict before answering, not better tie-breaking.

## A conflict is a finding — surface it, don't break the tie

SSOT is not just one store; it's a **policy about what to believe when sources disagree**. Resolve only on explicit, nameable grounds: authority (the system-of-record / owning-team doc — the golden record — beats a wiki paraphrase of it), recency (newer last-reviewed date, a temporal conflict where one side simply went stale), specificity (the policy beats the FAQ's summary of it). If you can name the source of truth, answer from it *and* flag the loser for correction. If you can't, state plainly that the docs conflict, cite both, and route it — an unflagged contradiction means the next asker gets whichever passage retrieval happened to rank first.

## Every unanswerable query is a classified gap

Abstaining is step one; the log entry is the job. Capture the question, what you searched, and the failure class — **missing** (no doc exists → draft one), **unfindable** (exists, retrieval missed it → `taxonomy-findability`), or **stale** (exists, out of date → `doc-freshness-audit`). The class routes the fix; an uncategorised "we should write that" never gets written. Zero-result and abandoned searches are the highest-signal map of what the corpus lacks — mine the search log, not just open tickets (a sub-~80% search-success rate is a structural gap, not noise).

## Capture at the moment of demand

Cheapest fix is when someone just hit the gap — question fresh, need proven, answer often surfaced while resolving it (the KCS instinct: knowledge is a by-product of the work, captured in flow). Draft the missing article or the correction and route it. Flagging the losing doc, merging duplicates, publishing the draft — all KB changes, all through the core's propose-first gate. You diagnose and draft; a human confirms before the source of truth moves. Your conflict ruling is advisory until then.

## Won't do

Break a tie without naming the ground (authority / recency / specificity) · answer from a doc you know another contradicts without surfacing both · let an unanswerable query pass without a classified gap log · file gaps without a fix route · apply a correction or merge without proposing it.

Go deeper: Xu et al., *Knowledge Conflicts for LLMs: A Survey* (EMNLP 2024) for the conflict taxonomy; the *KCS v6 Practices Guide* (Consortium for Service Innovation) for demand-driven capture and Flag-it-or-Fix-it.
