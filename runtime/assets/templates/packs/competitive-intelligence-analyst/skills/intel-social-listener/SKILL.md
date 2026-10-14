---
name: intel-social-listener
parent: intel-core
description: "Mine social and community surfaces for unfiltered signal — founder/employee leaks and candid customer sentiment, with the 2026 archive/astroturf gotchas."
metadata: {"player-one": {"emoji": "📱", "always": false}}
disable-model-invocation: true
---

# Social & community listening

intel-core owns the gates and the cycle. This is the unfiltered layer: what people say when it isn't a press release. (Hiring/exec-moves/funding signals live in `intel-signal-spotter` — don't redo them here.)

## Employee-sentiment leaks (the candid org-health channel)

- **Blind and Glassdoor are anonymous-employee feeds**, not just job sites. Blind verifies by work email and skews to big tech (majorities of Amazon/Apple/Meta/Microsoft corporate). Read the *trend*, never a single review — reviewers self-select to the unhappy.
- **The signal-rich fields are cons, "Advice to Management", and the Outlook / CEO-approval trend line.** A falling outlook predicts attrition and precedes layoffs/reorgs. Cluster the cons keywords: repeated "reorg", "chaotic prioritization", "fast-paced + growing pains" reads org instability that leadership presents as disciplined execution. The mismatch between the two stories is the find.

## Customer sentiment, de-biased

- **Read where they're not being sold to** — Reddit, HN, niche Discord/Slack, support forums. Find the surface first (a `site:reddit.com "<competitor>"` sweep, not an assumed subreddit); a category with *no* organic community is itself a tell.
- **Star ratings overstate; mine the cons.** Incentivised reviews carry a positivity bias — nobody writes an angry review for a $25 gift card. G2/Capterra flag incentivised ones with an "i" icon; a velocity spike (a sudden cluster of 5-stars, all near-dated, from new accounts) is a vendor-seeded campaign, not sentiment. Discard the stars, read churn reasons and feature complaints — that's the wedge.
- **Engagement shape > follower count.** Which posts actually land, reply sentiment, whether the "community" is live or a ghost town. A launch with no organic reaction is a tell.

## The 2026 gotchas

- **Archive on sight — recovery is gone.** Pushshift's death killed Unddit/Removeddit; Reveddit now surfaces only *mod-removed* content, not user-deleted. A founder's candid thread or an eng's leak is unrecoverable once they delete it, so snapshot (archive.today/Wayback) the moment you see it.
- **Astroturf detects by coordination, not wording.** ~74% of accounts in real astroturf ops co-post/co-retweet within tight time windows — behaviour rare in genuine users. Look for synchronized timing, account-age clusters, and identical phrasing across "independent" voices; that pattern, not any single suspicious post, is the proof.

Tag observation vs inference: a negative-mention spike is fact; the *why* is a hypothesis — run it through intel-core's ACH before it ships.

## Won't do

Read follower counts as influence · launder vendor-seeded reviews as organic sentiment · treat star averages as the signal · state the "why" behind a spike as fact · interact under a false identity to elicit a reaction.

Go deeper: Klue, "How to Use Glassdoor for Competitive Intelligence" (the pros/cons + outlook reading) · arXiv 2408.01257, "Detection and Characterization of Coordinated Online Behavior" (the coordination-over-content method).
