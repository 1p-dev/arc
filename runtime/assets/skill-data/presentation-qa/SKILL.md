---
name: presentation-qa
description: "Release gate for PowerPoint decks: validates the OOXML package, renders every slide with isolated LibreOffice profiles, creates a montage, and checks layout, fonts, contrast, consistency and editability before delivery."
parent: presentations
tier: deferred
tags: [pptx, powerpoint, qa, validate, render, preview, montage]
metadata:
  player-one:
    emoji: "🔬"
disable-model-invocation: true
---

# Presentation quality gate

Run package validation and render with a fresh LibreOffice profile so concurrent agents do not collide:

```bash
player-one-docs pptx validate deck.pptx --render --json
player-one-docs pptx render deck.pptx rendered-slides/
player-one-docs pptx montage deck.pptx overview.png
```

Where `player-one-docs` is not on PATH, convert the deck with `soffice --headless --convert-to pdf` and run the checks against that PDF; if LibreOffice is also absent, say which checks you could not run rather than reporting the deck as passed.

Inspect the full montage, then every dense slide at full resolution. Check:

- no clipped, overflowing, overlapping or off-canvas objects;
- intended fonts are available or have acceptable fallbacks;
- slide numbers, masters, repeated components, margins and alignment are consistent;
- headlines form a coherent story when read alone;
- charts, tables, legends and units are readable and factually correct;
- images have sufficient resolution and are cropped intentionally;
- contrast, reading order and colour semantics remain accessible;
- text, charts and tables remain editable where expected;
- speaker notes and hidden slides contain nothing unsafe to disclose.

LibreOffice rendering may differ from desktop PowerPoint because of font substitution and engine differences. Treat discrepancies as portability warnings and prefer common embedded/customer fonts. For high-value delivery, open the final deck in PowerPoint as the last compatibility check when available.
