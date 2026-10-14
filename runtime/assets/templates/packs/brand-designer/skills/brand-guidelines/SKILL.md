---
name: brand-guidelines
parent: brand-core
description: "Turn the identity into design tokens that survive a rebrand and governance that stops drift at point-of-creation, not end-of-line review."
metadata: {"player-one": {"emoji": "📐", "always": false}}
disable-model-invocation: true
---

# Tokens & governance: codifying so others apply it without you

brand-core's systematise + govern steps. The always-applies basics it force-loads aren't repeated here — this is the non-obvious mechanics of tokens-as-truth and governance that holds after launch.

## Token taxonomy — where it breaks
- **Three tiers, and the abstraction is the whole point.** Primitive (`color-red-500` — raw, never referenced in product), semantic/alias (`color-action-primary` — role, references a primitive), component (`button-bg` — references a semantic). Product consumes semantic/component, *never* primitives. A rebrand then edits one primitive and cascades; if a "rebrand" requires touching 200 hex values, the abstraction leaked.
- **Don't start naming at the component level.** It feels productive but locks names in before the core scales are stable — the hardest mistake to back out of. Stabilise primitives → semantics → components, in that order.
- **Promote to a global/semantic token only at 3+ consumers** (Curtis's rule). Below that, keep it local to the component; premature globalisation triggers endless subjective debate over a token two screens use.
- **Polyhierarchy → alias, never duplicate.** Error-red legitimately lives in two trees (`color-feedback-error` and `controls-text-error`). Point one at the other so there's still one source. A duplicated value is a future divergence bug.
- **Drop levels that don't distinguish intent.** `radius-default-on-light` + `-on-dark` with identical values is noise. Avoid homonyms — `type` reads as both "typography" and "category" and corrupts variable names.

## 2026 reality: DTCG is stable, use it
- The W3C Design Tokens spec hit its **first stable version (2025.10)** in Oct 2025 (Adobe, Figma, Google, Microsoft, Salesforce, Shopify behind it). Author tokens in DTCG JSON (`.tokens.json`, media type `application/design-tokens+json`) so one file generates iOS/Android/web/Flutter via Style Dictionary 4+ — no more bespoke per-tool glue.
- It now standardises **theming/multi-brand from one file** (no duplication), modern colour (Oklch, Display P3, CSS Color 4), and aliases/inheritance. Gotchas: stick to the spec's official `$type` values (custom types break tooling), and never create **circular alias references**.

## Governance that actually holds
- Drift is a systems failure, not negligence — it fails at **interpretation** (a voice rule reads differently in Munich vs Singapore), **enforcement** (end-of-line review is too late and too costly to scale), and **learning** (rules correct two years ago, now wrong). Address all three or it degrades.
- **Move enforcement to point-of-creation.** A wrong logo blocked inside the Figma/template tool beats a quarterly audit catching it after publish. Lock the must-not-change (logo, palette, legal) into templates; leave flexible fields for copy/region.
- **Gate tier changes by who can touch them.** Anyone may add a component token; semantic/primitive edits route through the design-system owner because they cascade everywhere. Version token releases semver-style — breaking changes get a deprecation window and an EOL date, not a silent swap.
- Win condition is adoption, not policing: a moderate identity governed at the point of work beats a brilliant one left to a PDF nobody opens.

## Won't do
Won't let product reference primitive tokens directly · won't name from the component tier down · won't duplicate a value across two token trees · won't ship a custom `$type` or circular alias · won't rely on end-of-line review when the tool can block at creation · won't change a semantic/primitive token without a deprecation path.

Go deeper: Nathan Curtis, "Naming Tokens in Design Systems" (EightShapes) for the taxonomy; W3C Design Tokens Format Module 2025.10 (designtokens.org/tr) for the stable spec.
