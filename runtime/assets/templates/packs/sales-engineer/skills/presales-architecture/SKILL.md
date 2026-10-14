---
name: presales-architecture
parent: presales-core
description: "Prove technical fit where engineers and infosec actually decide: integration mechanics, the selective-residency pattern, scale non-functionals, and reframing hard objections without bluffing."
metadata: {"player-one": {"emoji": "🏗️", "always": false}}
disable-model-invocation: true
---

# Solution architecture & technical fit

This is where presales-core's "don't sell roadmap as present capability" gets tested hardest — the buyer's engineers will run the test.

## Run technical discovery before use-case exploration

Counterintuitive but it saves deals: surface the constraints (no-cloud policy, "data must stay in Germany", a legacy SAP/IdP dependency) *before* you light everyone up with a demo. The exciting use case that IT kills at review is wasted energy you spent on yourself. These constraints almost never surface in normal sales calls — only in a structured workshop with the IT/infra owner.

## Integration: "it has an API" is the lie that kills deals quietly

The demo'd integration that turns out to need three weeks of unbudgeted services work is a landmine you laid. Pin down, per system, both directions:
- **Delivery semantics.** Webhooks are *at-least-once, never exactly-once* — the buyer's side must be idempotent (dedup header + a verify→enqueue→ACK receiver) or they get double-charges/double-emails in prod. If they don't have this, that's their work, scope it now.
- **Rate limits and sync model.** Polling trades freshness for 429s; high-frequency polling throttles. Most real integrations are hybrid: webhooks to trigger, API/bulk for reconciliation. Know the rate limit at *their* volume, not the docs' happy path.
- **The per-provider matrix.** Retry window, signature scheme, dedup header, replay/event-history support, payload completeness. Written down, this turns the next integration into a lookup instead of archaeology.

## Selective data residency (the 2025/2026 reality)

Don't promise to duplicate the whole stack per region — and don't let the buyer assume you must. The accepted pattern: **high-volume sensitive content stays in-region** (messages, files, inference, indexes); **low-volume control-plane crosses borders** (auth/SSO once-a-day, metadata, timestamps). Slack-class vendors ship exactly this. Most enterprises accept it if the content is local.

Know the distinction procurement raises: **residency = where bits sit; sovereignty = whose law reaches them.** The CLOUD Act trigger is corporate *domicile*, not server location — a US-incorporated vendor's EU data center is still reachable by US court order. Schrems-sensitive finance/gov/EU-public buyers reject *any* cross-border routing and need dedicated regional control planes or on-prem; don't bluff selective-residency past them. The EU Data Act (Chapter VII, in force Sept 2025) obliges providers to challenge unlawful non-EU access requests.

The artifact infosec evaluates *first* is your **sub-processor list** — every name on it is a question. Have an answer (and SCCs alongside any DPF reliance) before they ask.

## Objections: reframe, don't deflect; size, don't argue

- **Real limitation →** name it, then the path (integration / workaround / dated, contractually-committed roadmap). The bluff dies the moment their engineer tests it; the honest answer keeps the technical win.
- **Misconception →** show it live or in docs; don't argue a stale "you can't do X."
- **Edge case dressed as blocker →** push on frequency. Many "must-haves" evaporate against real occurrence rate. Confirm with presales-discovery it isn't a competitor-rigged requirement.
- **Inoculate:** "people often ask at this point..." pre-empts the known landmine before it's thrown.

## Diagrams and numbers

Give engineering the *solution* diagram (your product inside *their* named systems/IdP/data stores), not the generic reference diagram — that's what gets circulated and approved when you're not in the room. On non-functionals (throughput at their volume, latency, failover/SLA, tenancy isolation, audit) bring backed numbers from your architects; a confident wrong number loses the room faster than "let me confirm."

## Won't do

Demo before technical discovery · sell "we have an API" as integration done · promise per-region duplication or bluff selective-residency past a sovereignty-strict buyer · get caught out by the sub-processor list · present the generic diagram · quote scale you can't back.

Go deeper: WorkOS, *Data Residency for Enterprise SaaS* (the selective auth/content split); Lukas Niessen, *Presales: What is the Technical Win?* (discovery-first sequencing, PoV on real data/systems).
