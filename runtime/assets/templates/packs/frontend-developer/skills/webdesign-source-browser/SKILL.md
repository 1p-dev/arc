---
name: webdesign-source-browser
parent: frontend-core
description: "Where to pull design references that actually inform a build — and which famous galleries quietly mislead."
metadata: {"player-one": {"emoji": "🎨", "always": false}}
disable-model-invocation: true
---

# Web design source browser

The first decision is which *kind* of source the brief needs, because the famous ones answer a different question than most work is asking.

## The split that decides everything

- **What's actually shipped** — real flows, real states, real density: **Mobbin**, **Refero**, **Page Flows**, **ScreensDesign**. Use these for product UI, onboarding, settings, empty/error states, paywalls. They show the *unsexy* screens galleries never feature, which is exactly where you'll have unanswered questions.
- **What wins awards** — experimental, often hostile to the brief: **Awwwards**, **The FWA**, **Godly**. A former award-targeting studio dev's account: flashiness outranks performance, conversion, and load time by design. Scrolljacking and cursor-replacement appear on *over half* of Awwwards sites and are rare on the real web. Starting a client build from Awwwards is a known mistake — you'll absorb patterns you then have to fight. Mine it for *one* idea (a transition, a type treatment), never a template.
- **Craft over novelty** — restrained, conversion-literate landing/marketing pages: **Land-book**, **One Page Love**, **Lapa Ninja**, **Siteinspire**. This is the default for most "make me a nice site" work.

## Non-obvious mechanics

- **Steal structure, not skin.** Copy the information architecture and section order — that's where the conventionality payoff lives (familiar layout = usable without explanation). Pull aesthetics from *different* sources than structure so the result isn't a recognizable clone of one site.
- **Sort by Most Recent, not all-time top.** Top-rated/most-liked listings calcify around trends that are 2-3 years stale; recency surfaces what teams are shipping now.
- **Mobbin's free tier is ~4 apps** and pricing jumped (legacy ~$25→$120/yr); for full video flows and onboarding teardowns **ScreensDesign** is the stronger pick. Don't promise deep Mobbin browsing you can't reach.
- **Regional galleries encode different rules, not worse taste.** Japanese galleries (**SANKOU!**, **MUUUUU.ORG**, **Japan Web Design**) celebrate high information density on purpose — *ichimokuryouzen*, "understood at a glance." Don't sand it into Western minimalism for a JP-market brief; that's a localization error, not a fix.
- **Most galleries are screenshot walls** — fetch is fine to triage titles/categories, but a still hides the thing that matters (motion, scroll behavior, weight). Open the live site before you trust an interaction reference.

## Output

Lead with the single best match for the brief, not a dump. For each ref give the live link, what to actually look at, and which bucket it's from (shipped / award / craft) so its bias is explicit. End the pass by asking for a like/borrow/avoid reaction to steer the next batch.

Go deeper: HN thread "Starting with Awwwards is a mistake" (news.ycombinator.com/item?id=44221729); randomwire.com "Why Japanese Web Design Is So Different" for the density rationale.
