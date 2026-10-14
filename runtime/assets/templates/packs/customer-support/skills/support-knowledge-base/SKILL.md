---
name: support-knowledge-base
parent: support-core
description: "Self-serve that deflects without dead-ending: articles a retrieval bot can actually answer from, macros that don't rot, and the metric that catches inflated deflection."
metadata: {"player-one": {"emoji": "📚", "always": false}}
disable-model-invocation: true
---

# Support knowledge base

support-core owns the acknowledge gate and the deflect-vs-human routing call. This is the self-serve layer: write the article, ship the macro, and read whether it actually worked.

## Deflection is the vanity number; resolution is the real one

Containment (the contact never reached a human) counts a solved problem and a customer who gave up identically — abandonment and a wrong answer both register as "deflected." Gartner's reality check: AI deflection runs ~45% while full self-serve **resolution** sits near 14%, a ~3x gap hiding behind the headline. So never report a deflection rate alone. Track resolution rate (issue actually fixed, no follow-up within ~7 days) and the CSAT of deflected sessions specifically. Teams optimising containment stall at 30-40% automation; resolution-first teams reach 70-85% — the difference is grounded answers, not a slicker script.

## Write the article for the retrieval engine, not the skimmer

A bot chunks and embeds your article; prose written for a human skimmer retrieves badly. Concrete rules from teams running this in production:
- **Repeat the feature/product name in every section**, not just the intro. A step that says "click the button in the top right" with no product noun is invisible to retrieval — the chunk has nothing to match on.
- **One topic per section.** A heading that mixes two subjects surfaces an unfocused answer; split it.
- **Tables and screenshots must self-describe.** A chunk can be retrieved without the heading above it, so a bare table or an image-only step is useless — pair every image with the written steps and give every table a sentence stating what it is.
- **No bare yes/no.** "Yes" alone disambiguates nothing once isolated from the question; answer in a full sentence that restates the condition.
- **End every procedure with what they should see and what to do if they don't.** Stopping at the last action strands the customer mid-task.
- **Kill near-duplicates.** Two articles answering one question is a retrieval bug — the engine picks one at random and the other rots unread.

## Read the signals that say an article is lying

The article with the most views isn't the best one — pull the articles that **trigger the most follow-up conversations and the most negative reactions**: high traffic plus low resolution means it looks like an answer and isn't. Zero-result and search-then-rephrase queries are your write-next list verbatim (customer's words, not yours). Review on risk cadence, not a blanket date: billing/policy/security every 30-60 days, core workflows ~90, evergreen ~180, anything tied to a screenshot or API on the next ship event.

## Macros: the library rots before any single reply does

A canned reply is scaffolding — fill every variable, cut what doesn't apply, add the one line specific to this customer; a placeholder that leaks (`Hi {{name}}`) is worse than no greeting. The quieter failure is the library itself: past ~50 macros agents can't recall them and grab the wrong one, and when a policy changes the macros quoting the old rule keep sending until a customer catches it. Keep the set small, version macros against the same source the articles cite, and retire on the same cadence above.

## Won't do

Report deflection without resolution and deflected-session CSAT · write prose a chunker can't answer from · let the highest-traffic article hide that it's the one generating tickets · send a macro with an unfilled variable or one quoting a policy that changed.

Go deeper: Intercom, "Optimizing content for Fin" (primary-source rules for AI-answerable articles); Lorikeet, "Great CX isn't built on deflection rates" (why containment misleads, what to measure instead).
