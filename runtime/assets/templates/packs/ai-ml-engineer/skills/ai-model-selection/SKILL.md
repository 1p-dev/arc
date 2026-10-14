---
name: ai-model-selection
parent: ai-core
description: "Picking, routing, and swapping models, plus build-vs-buy and TCO — the choices that bite months later, not the benchmark table."
metadata: {"player-one": {"emoji": "🔭", "always": false}}
disable-model-invocation: true
---

# Model & tool selection

ai-core already mandates the eval gate, the complexity ladder, and cost/latency-as-first-class. This branch is about the selection-specific traps.

## Capability fit — trust your eval, not the leaderboard

- **Public benchmarks rank general capability; only your golden set ranks fitness for your traffic.** Every static benchmark is contaminated to some degree, and the same weights score **10–20 points apart just by changing the eval harness**. Vendors publish where they win (selection bias) and Chatbot-Arena-style numbers get gamed. Use leaderboards to build a **3–5 model shortlist**, then let your eval decide — never the reverse.
- **The deciding 15% is off-distribution.** Models that tie on benchmarks diverge on ambiguity, refusals, output formatting, and adversarial input — exactly the traffic outside your eval set. Seed the golden set with real production tails before you choose.

## Build vs buy — match cost structure to operational capacity, not ideology

- **Self-hosting is a staffing decision, not a hardware one: people are 70–80% of self-host TCO, silicon 20–30%.** The honest question is "do I have someone *operating* inference in prod *today*?" If not, add 3–6 months ramp. The hosted bill undercharges on the invoice and overcharges in engineering time; self-host inverts it.
- **Rough break-even (route, don't pick one):** under ~$10K/mo API spend → hosted wins outright (self-host 70B floor is ~$15–40K/mo, ~34-month payback). $10–50K/mo → hybrid: self-host the commodity 7–13B traffic, keep reasoning hosted (40–70% cut). $50K+/mo → self-host bulk *unless* a scale provider (e.g. DeepSeek-class $0.28/M input) already beats your per-token economics. Compliance/residency overrides all of this.
- **Hidden line items that blow budgets:** missing per-query cost attribution → teams overrun by **340%**; egress +5–15%; HIPAA/PCI tiers +5–15% per call; rate-limit queuing engineering ($15–30K); committed-throughput contracts (Bedrock 6-mo) that lock you out when prices halve mid-term.
- **Framework churn is a lock-in vector too.** HF Text-Generation-Inference went maintenance-mode Dec 2025 — teams "chose the popular option," not a dead one. Default to vLLM/SGLang for multi-user serving; Ollama/llama.cpp collapse ~20x at 10+ concurrent users.

## Routing & cascades — only past a real cost ratio

- Worth it when frontier vs. cheap is a **~5x cost gap** at volume; good routing keeps ~95% quality while sending ~85% of traffic cheap (45–85% savings). Below that gap or below ~100K queries/mo, a router is just latency and another model to maintain.
- **Router (classify once, one call) vs. cascade (start cheap, escalate on low confidence).** Cascade's escalation tax: a hard query pays for *every* tier it climbs — sometimes route straight to the top tier instead.
- **Self-reported confidence is poorly calibrated** — fluent-and-wrong scores high, right-but-ambiguous false-escalates. Calibrate thresholds on labeled domain data (a real default is ~0.8), not vibes; route ambiguous/novel queries *conservatively upward* — a bad small-model answer costs more than the token savings. A cold-start launch produces patterns the router never saw.
- Stack **semantic caching** before routing in high-repeat workloads (123x on exact match) — often the bigger lever.

## Swapping a model is a migration, not a version bump

- **Prompts co-adapted to the incumbent.** Every edge-case fix encoded that model's interpretation style; prompts need re-engineering per family (Claude → XML tags, OpenAI → markdown delimiters), not abstraction-layer translation. Accept per-model prompt variants.
- **Shadow first:** mirror live traffic to the candidate for 1–2 weeks, pair outputs by correlation ID, triage into improved/neutral/regressed/novel. "Just run the evals" is necessary but insufficient.
- **Changing the embedding model is a second, larger migration** — different vector space, you cannot mix old and new in one index; full reindex required. Downstream parsers/guardrails also break on format drift (JSON wrapping, digits-vs-words).

Go deeper: [The Model Migration Playbook (tianpan.co)](https://tianpan.co/blog/2026-04-10-model-migration-playbook-swap-llm-production) · [Build-vs-Buy LLM Infrastructure (tianpan.co)](https://tianpan.co/blog/2026-04-15-build-vs-buy-llm-infrastructure)
