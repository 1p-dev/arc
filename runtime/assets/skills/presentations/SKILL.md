---
name: presentations
description: "Router for presentation work: create or redesign an editable PowerPoint deck, inspect or edit an existing .pptx, apply a customer template or brand, write investor-deck content, convert slides, render slide previews, or validate a deck before delivery. Load this first for PowerPoint, PPTX, slides, decks and presentations."
tier: deferred
tags: [router, presentation, powerpoint, pptx, slides, deck, design, edit, create, validate]
metadata:
  player-one:
    summary: "Router for slides, decks and presentations: create, redesign or edit an editable PowerPoint (.pptx) deck, apply a customer template or brand, write or critique an investor pitch deck, read a deck's text and notes, make a Google Slides presentation, export a PDF copy, and render and check every slide before delivery. Maps the request to the hidden deck skills (`pptx-files`, `document-design`, `presentation-qa`, `pitch-deck-writing`), `markitdown` or `google-workspace`."
    emoji: "📊"
disable-model-invocation: true
---

# Presentations router

Load the child skills that match the request.

| Intent | Load |
|---|---|
| Create, inspect, patch, or export a local `.pptx` | `pptx-files` |
| Establish the visual system, use a supplied template, or redesign slides | `document-design` |
| Render every slide and check overflow, hierarchy, consistency, and package integrity | `presentation-qa` |
| Develop or critique an investor/fundraising narrative | `pitch-deck-writing` |
| Read a deck mainly for its text and notes | `markitdown`; use `presentation-qa` as well when visuals matter |
| Create or edit a cloud-native Google Slides presentation | `google-workspace`, then `gws-slides` |

Local PowerPoint output must remain editable unless the operator explicitly asks for a flattened rendition. A PDF export is a companion, not a replacement for the `.pptx`.

A customer-supplied deck, template, logo, palette, type system, or reference image is the design authority. Player One branding may be used only when the customer chooses it as a reference or template. Do not impose a Player One house style.

Before delivery, load `presentation-qa` and inspect rendered slides. A valid ZIP package can still contain clipped text, missing fonts, broken charts, or unreadable layouts.
