---
name: devrel-docs
parent: devrel-core
description: "Reference & getting-started on the Diátaxis split: complete API reference with documented errors, generated from source so it can't drift."
metadata: {"openclaw": {"emoji": "📚", "always": false}}
disable-model-invocation: true
---

# Reference & getting-started

## Diátaxis: place each page before you write it

Four modes, never blended on one page — mixing them is the top cause of confusing docs. Two axes: is the reader **doing** or **knowing**, **studying** or **working**?

- **Tutorial** (doing+studying) — guided lesson, you own success. → `devrel-tutorials`.
- **How-to** (doing+working) — directions for a competent user with a real goal; starts from *their* situation.
- **Reference** (knowing+working) — neutral facts in the system's own shape (module → method); only *what is*.
- **Explanation** (knowing+studying) — the *why*: design, trade-offs.

When writing reference and the urge to explain *why* hits, **don't — link to the explanation.** Why-prose wedged into reference breaks both.

## Generated-from-source is necessary, not sufficient

~75% of production APIs vary from their published spec; hand-maintained reference rots silently. So generate from the source of truth (OpenAPI emitted at build time by FastAPI/NestJS-Swagger/Swashbuckle, or docstrings) — never hand-edit a second copy. But generation alone is a trap:

- **Generators drop things silently.** Error responses, `$ref`'d enum examples, and defaults frequently never reach the emitted spec. Don't assume "generated" means "complete" — assert it: a Spectral rule that *fails CI* when an operation has no 4xx/5xx response, a param has no description, or an enum has no example.
- **A raw generated spec is skeletal**, not good reference — bare types, no business context. The fix that scales is an **OpenAPI Overlay**: writers add descriptions/examples in a separate overlay doc (JSONPath-targeted actions) that re-applies on every regen, so prose never gets clobbered and the spec is never forked.
- **Spec ≠ runtime.** A spec can be internally valid and still lie about what the server actually does. The gate that stops *drift* (vs. neglect) is **contract testing** — Dredd / Schemathesis / Pact running the spec against the live API in CI, blocking merge on mismatch. Generation prevents neglect; contract tests prevent drift.

## The error table is the contract, and everyone omits it

Every entry states params, types, defaults, return shape — **and the errors it raises.** That table is the part teams skip and the part integrators need most. Make errors first-class:

- **Adopt RFC 9457 problem-details** (`type`, `title`, `status`, `detail`, `instance`). The `type` is a URI that **dereferences to the docs page for that error** — the error payload itself routes the developer to the fix, and your error index *becomes* the docs. Beats a flat status-code table: 401-vs-403 explained once, real payloads shown, each entry says what to do next (retry / fix input / contact support).
- Document errors **per endpoint and** in one global index; let developers trigger a sample of each.

## Getting-started

Parent owns time-to-first-success and the landing-page rule. Reference-specific add: the quickstart's one runnable snippet must be **the same spec's example** (overlay-authored, regen-safe), so the first thing copied can't be stale.

## Won't do

Hand-maintain a second copy of reference · ship an endpoint with no documented errors · trust a generated spec without a coverage lint and a contract test · fork the spec to add prose (overlay instead) · wedge why-essays into reference.

Go deeper: OpenAPI **Overlay Specification 1.0** (spec.openapis.org/overlay) for regen-safe prose; **RFC 9457** (rfc-editor.org/rfc/rfc9457.html) for error `type`-URI-to-docs.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
