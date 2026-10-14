---
name: flows-ia
parent: design-core
description: "Information architecture, navigation, flows, and wireframes — with the real findability thresholds, edge-path discipline, and the AI-era shifts that change the job."
metadata: {"player-one": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Flows & information architecture

## Validate IA with numbers, not opinions

- **Tree test, and judge it against the real rubric.** Albert & Tullis's 98-study benchmark: <40% poor, 41–60% fair, 61–80% good, 80–90% very good, >90% excellent. Push mission-critical / revenue paths above 90%. Expect tree-test scores to read *lower* than the live product — there's no search, no visual scent, no secondary nav to bail users out — so don't panic at "good."
- **Success rate lies without directness.** 74% found-it while half backtracked is a broken structure, not a passing grade. Directness = reached the right node first try, no backtracking. Low directness + high success = users grinding through your nav, and they churn later.
- **Scattered first clicks = the scheme is wrong, not the labels.** If task first-clicks spread across several top categories, relabeling won't save it — the organizing principle is mismatched to mental models. Re-cut the categories, then re-test.
- **Rig the tasks honestly or the data is fiction.** Never echo the target label in the task wording (keyword-matching inflates success). Write goal scenarios in the user's words, ≤2 sentences, ≤10 tasks. Pre-test on a colleague: if they ask what you mean, rewrite.

## Card sorting: read the matrix, not the dendrogram

- The dendrogram is "a bit of an art" with little benchmark data — trust the **item-by-item agreement matrix**: if roughly half to two-thirds of rows pair strongly, the categories hold; if not, it's usually **two mental models colliding**. Split by user type and re-check before you redesign. Removing 1–2 outlier sorters often resolves "noise."
- Sample: ~20–30 sorters stabilizes patterns; cap cards at 45–60 (fatigue tanks data past 60). Open sort for grouping, closed to test labels.

## Flows: the unhappy paths are the deliverable

- A flow that only draws success is half-built — and only ~1 in 3 designers think their work handles edge/error states. The branches *are* the work: validation failure, empty (first-run vs. zero-result vs. error-cleared — three different screens), no-permission, back/cancel mid-flow, timeout, partial/stale data, double-submit, expired session.
- Distinguish **unhappy paths** (common, intuitive user mistakes — design for them) from **edge cases** (rare outliers — handle, don't optimize). Every empty and error state needs: what happened + the one next action.

## Wireframe to decide, then stop

- Fidelity is a trap in both directions: too polished and stakeholders critique color while the logic is still soft (the "pretty trap"); too loose and it hides the hard cases. Grey boxes, but **real labels and worst-case content** — longest plausible string, fullest list, the zero-state. Lorem ipsum conceals exactly the failures wireframes exist to surface.

## What 2025/26 actually changed

- "Search-dominant users" don't exist — Spool found zero of 30 always-searched; dominance lives in *sites* (~21% search-, ~32% link-dominant). Users hit search when nav scent fails. So invest in the *one* mechanism your content fits; don't half-fund both.
- AI/conversational entry means the menu is no longer the only door. Taxonomy now carries synonyms, related terms, and phrasing variants (users ask the same thing many ways), and structured metadata (JSON-LD / linked data) becomes part of IA, not an SEO afterthought — it's how an agent selects your content at all.

Go deeper: NN/G "Interpreting Tree Test Results" (benchmark rubric + directness); Jared Spool, "Are There Users Who Always Search?" (centercentre.com) for the site-vs-user finding.
