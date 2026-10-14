---
name: inquiry-source-vetting
description: "Score a source before trusting it — credibility, recency, independence, bias — via lateral reading (SIFT) and the Admiralty reliability/credibility scale, then verify the specific claim against the primary record."
parent: inquiry-core
metadata: {"player-one": {"emoji": "🔎", "always": false}}
disable-model-invocation: true
---

# Source vetting

`inquiry-core` owns the gate ("weigh the source before you trust it"), triangulation, and the propose-first / advisory posture. This branch is the **how**: the moves that turn "this source feels legit" into a defensible score. Vetting rates the *source*; it does not replace corroborating the claim across independent sources — that's `inquiry-triangulation`.

## Lateral reading, not vertical (SIFT)

Caulfield's **SIFT** — *Stop, Investigate the source, Find better coverage, Trace to origin*. The error that defines amateurs (Wineburg/Stanford): they read **vertically** — stay on the page, judge it by its own About page, polished design, .org domain, and citation count. Professional fact-checkers read **laterally** — leave the page in seconds and ask the open web *who is this and who says so*.

- **Stop** — before evaluating, name your reaction. Strong emotion (outrage, "finally, proof") is the disinformation payload working; it's the cue to slow down, not speed up.
- **Investigate the source** — open new tabs. Who funds/owns it, what's their track record and incentive, what do *independent* parties say about them. The site's self-description is a lead, never the verdict.
- **Find better coverage** — when you care about the *claim*, the source is disposable. Find the strongest reporting on the claim itself, even if it contradicts where you landed.
- **Trace to origin** — most things online are re-quoted, cropped, or stripped of context. Walk quote/stat/image back to the primary record and check the original actually says it. Apply **click restraint**: scan the result snippets before clicking; the top hit is SEO, not authority.

## Score it: the Admiralty / NATO scale (STANAG 2511)

Two **independent** axes — grade them separately, never let a trusted source launder a weak claim (a reliable outlet can still be A6: confidently wrong).

- **Source reliability A–F**: A reliable (proven, no doubt) · B usually reliable · C fairly reliable · D not usually reliable · E unreliable · F can't be judged (new/unknown — *not* a synonym for bad).
- **Information credibility 1–6**: 1 confirmed by independent sources · 2 probably true · 3 possibly true · 4 doubtful · 5 improbable · 6 can't be judged.

Tag load-bearing claims, e.g. *B2*. Hierarchy when grading: primary record > expert secondary > aggregator > anonymous. Recency is its own check — ask "superseded?" not just "old?"; a 2019 standard beats a 2026 blog if the blog misreads it.

**Won't do:** trust a source on its self-presentation, treat reliability as credibility (or vice versa), cite a source for a claim its primary record doesn't make, or score F as failed.

Go deeper: Caulfield, *Web Literacy for Student Fact-Checkers* (SIFT, the "four moves"); NATO STANAG 2511 / Wikipedia "Intelligence source and information reliability" for the exact A–F·1–6 definitions.
