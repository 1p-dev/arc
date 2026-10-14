---
name: redline-agreement-types
parent: redline-core
description: "What's load-bearing per contract family — NDA, MSA, SOW, order form, SaaS subscription — and the order-of-precedence trap where a hurried SOW silently overrides the MSA's liability cap. Load when you need to know which terms move risk in this document type and which document wins a conflict."
metadata: {"player-one": {"emoji": "🗂️", "always": false}}
disable-model-invocation: true
---

# Agreement types — what's load-bearing per family

`redline-core` owns the not-legal-advice line, the locator + whole-document gates, propose-first, and the order of work. This branch is the type-specific layer: where the risk concentrates in each family, and the precedence trap that lets one document quietly undo another.

## Read the stack before any clause — precedence is the trap

Multi-doc deals (MSA + SOW + order form + DPA + SLA) rank by an **order-of-precedence clause**. The default *should* be MSA-over-SOW, but two things break it.

1. **Silent override.** An MSA caps liability at "fees paid in the last 12 months"; a delivery-team SOW, copy-pasted in a hurry, says the vendor is "fully responsible for any and all losses." If the precedence clause is missing or vague, the contract argues with itself.
2. **Lex specialis.** Courts apply *specific-over-general* (the SOW is the specific, later document), so absent explicit language the **SOW can win** — and SaaS order forms almost always rank **above** the MSA by design. Kirkland's read of *Reynolds* (Del.): don't trust a court to apply specificity for you — drafters must say it.

Fix to propose: a precedence clause stating the MSA controls **unless** the SOW names the exact MSA section it overrides, with both parties' sign-off. A bare "this SOW prevails" is not enough — the disciplined override is a `Notwithstanding Section X of the MSA…` anchor that pins *which* protection is yielding and *how far*, so the cap isn't blown wholesale by accident. Flag any one-line SOW/order-form term touching cap, indemnity, IP, or payment as a precedence question first, clause second.

## What actually moves risk, per family

- **NDA** — Term should track how long the info stays sensitive, **not** a reflexive "perpetual." Perpetual fits genuine trade secrets only (protection depends on continued secrecy); 1–5 years suits ordinary business info. The **residuals clause** is the one that swallows the rule — it frees the "unaided memory" of personnel from confidentiality (Common Paper's default mutual NDA omits it for that reason); as discloser, cut or tightly bound it. Mutual vs. unilateral changes *who* carries the duty: in a mutual NDA every restriction lands on you too.
- **MSA** — The umbrella holding the cap, indemnity, IP, warranty, and insurance for *all* future work. Its protections are only as strong as the precedence clause defending them from downstream SOWs/order forms (above).
- **SOW** — Scope, deliverables, acceptance, milestones, price. Watch for commercial terms (payment, cap, IP assignment) smuggled in that contradict the MSA, and vague acceptance ("to client's satisfaction"). Confirm it **incorporates the MSA by clear, identified reference** — a vague pointer to an unseen agreement is an enforceability hole.
- **Order form** — The one-page commercial sheet, and a minefield of single-line traps: `perpetual`, `auto-renew`, **true-up with no true-down** (you owe overage at year-end; usage drops don't refund), and overage/usage pricing buried in an appendix. It typically **controls over the MSA**, so a favorable MSA term can be overridden by a line nobody read.
- **SaaS subscription** — Master subscription agreement + order form + SLA + DPA, often clickwrap and **unilaterally amendable**. Precedence stacks vary by vendor (e.g., Order Form > MSA > Documentation, sometimes SLA/DPA layered between). Flag the change-of-terms mechanism and SLA-credits-as-sole-remedy; liability, data terms, and service credits often live in different documents that rank differently.

Honour the core: propose, don't execute; flag with a locator; advisory, not authoritative. Where precedence or governing law is unfamiliar or stakes are high, say so and route to qualified counsel.

Go deeper: Kirkland & Ellis, "Reconciling Overlapping General and Specific Contract Terms" (specific-over-general canon + the drafting fix); Common Paper standard MSA / Cloud Service Agreement + Cover Page (commonpaper.com/standards — open framework for caps, order forms, SOWs).
