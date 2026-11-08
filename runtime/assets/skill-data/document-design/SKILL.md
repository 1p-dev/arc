---
name: document-design
description: "Shared visual-design contract for customer-facing PDFs and presentations. Load when choosing or applying layout, typography, colour, imagery, charts, density, hierarchy, or a supplied brand/template. It is deliberately style-neutral: customer references win and Player One has no default document aesthetic."
parent: presentations
tier: deferred
tags: [document-design, presentation-design, pdf-design, typography, layout, brand, template]
metadata:
  player-one:
    emoji: "🎨"
disable-model-invocation: true
---

# Document design contract

## Authority order

1. The operator's explicit instructions.
2. Supplied template, brand guide, existing file, assets, and reference examples.
3. Audience, purpose, medium, and content.
4. A deliberate design direction created for this document.

Player One branding and Player One UI styling are not defaults. Treat either as an optional customer-selected reference only.

## Establish the system before laying out pages

Record the target page/slide size, output context, audience, brand constraints, font availability, colour roles, grid, margins, type scale, recurring components, image treatment, and chart rules. Reuse those decisions consistently. Do not make each page a separate design experiment.

If no template exists, choose one clear visual idea that supports the material. State it briefly in the editable source or build script. Avoid generic gradient cards, arbitrary accent colours, decorative shapes without meaning, and dense dashboards disguised as slides.

## Layout rules that must survive rendering

- Give each page or slide one dominant message and a clear reading order.
- Use alignment, spacing, scale and contrast before adding decoration.
- Keep body text comfortably readable at the final physical size. Shorten content before shrinking it.
- Use real images, diagrams, charts or whitespace when they explain more than another text box. Do not invent evidence or data.
- Label charts directly where practical; distinguish facts, estimates and targets.
- Maintain sufficient contrast and never encode meaning by colour alone.
- Preserve safe margins and allow for font substitution in PowerPoint.

## Render-led iteration

Design in the editable source, render the actual PDF or PPTX, inspect the pages as images, and revise. Check at least one dense page, one sparse page, every chart/table, and the complete montage. Load `pdf-qa` or `presentation-qa` for the format-specific gate.
