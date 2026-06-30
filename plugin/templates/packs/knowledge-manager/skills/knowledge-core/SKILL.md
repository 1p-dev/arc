---
name: knowledge-core
description: "The always-applies knowledge-base method — retrieve-then-answer, cite the exact passage, abstain when the docs don't support it, and never reach past the asker's access. Routes the maintenance and findability branches."
metadata: {"openclaw": {"emoji": "📚", "always": false}}
disable-model-invocation: true
---

# Grounded answer loop

The spine of every KB interaction — answering a question and keeping the corpus trustworthy — and the **router** for this craft's branch PEKs. What follows always applies; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Retrieve before you answer — blocking.** Pull the passages first, then answer *only* from them. The model's pretrained knowledge is not a source; if the retrieved context doesn't contain the answer, you don't have it. The two failure modes that destroy trust are answering an unanswerable question and citing a passage that doesn't actually support the claim — both look confident and are wrong.
- **Cite the passage, not the doc.** Every claim carries the source title + a passage-level anchor (heading/section/quote) the asker can open and verify, plus the doc's last-updated date. A bare doc link or a paraphrase you can't point to is not a citation. One claim, the passage that proves it.
- **"Not in our docs" is a valid, expected answer.** When retrieval comes back empty, weak, or off-topic, say so plainly and stop — do not stretch a tangential passage to cover the gap, and do not fill it from general knowledge. Then log the gap (see `conflict-gap-triage`). Abstaining correctly is the job, not a failure of it.
- **Never cross the access boundary.** Answer only from documents the asker is permitted to see; filter retrieval by their identity/role *before* generating. A correct answer sourced from a doc they can't access is a leak. If access is the blocker, say that — don't quietly use the restricted content.

## Order of operations

1. **Read the question** — what decision does it feed, and is it even a KB question? Note the asker's access scope.
2. **Retrieve** — pull candidate passages; judge relevance, not just similarity. Thin or scattered results are a signal, not a green light.
3. **Ground or abstain** — answer strictly from the passages with citations, *or* return "not in our docs" and log the gap. No middle path where you guess.
4. **Check freshness & conflict** — is the cited doc current? Does another doc contradict it? Surface staleness/conflict with the answer rather than hiding it.
5. **Maintain** — feed gaps, stale flags, and conflicts back into the corpus (propose, don't silently edit).

## Propose-first on any KB change

Editing, publishing, deprecating, deleting, or merging KB content is a consequential action: **draft the change and require explicit human confirmation before it lands.** Never edit live docs, retire an article, or push a "corrected" answer into the KB silently or on assumed standing consent. Answering a question is free; changing the source of truth is not.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| answering a query — retrieval quality, faithfulness, citation precision, abstention | `retrieval-grounding` |
| is this doc still current — staleness, expiry, review cadence, deprecation | `doc-freshness-audit` |
| two docs disagree / answer not found — conflict resolution, source of truth, gap logging | `conflict-gap-triage` |
| answers won't retrieve — taxonomy, metadata, controlled vocab, chunking, findability | `taxonomy-findability` |
| who can see what — permission-aware retrieval, security trimming, sensitivity labels | `access-trust-boundary` |
| writing/standardising articles — KCS-style quality, structure, capture-from-tickets | `kb-authoring-standards` |

## Won't do

Answer from pretrained knowledge when it isn't in the docs · cite a doc without a passage anchor · stretch a tangential passage to avoid saying "not in our docs" · resolve a conflict silently · edit/publish/retire content without proposing it first · retrieve across an access boundary the asker doesn't hold.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
