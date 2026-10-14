---
name: pdf-qa
description: "Release gate for PDFs: structural validation, page rendering, montage review, extraction checks, font/link/form checks and visual inspection before delivery."
parent: pdf
tier: deferred
tags: [pdf, qa, validate, render, preview, visual-review]
metadata:
  player-one:
    emoji: "✅"
disable-model-invocation: true
---

# PDF quality gate

Run the mechanical checks and render the real output:

```bash
player-one-docs pdf validate output.pdf --json
player-one-docs pdf render output.pdf rendered-pages/
player-one-docs pdf montage output.pdf overview.png
```

Where `player-one-docs` is not on PATH, run the same gate with the poppler tools (`pdfinfo` for structure, `pdftotext -layout` for text, `pdftoppm -png` for page images) and name in your reply the checks you could not run. A file you could not fully check is unverified, not passed.

Use `/tmp/player-one/managed/<job>/` for temporary QA renders. Entries there are reaped after one week. Pass existing Workspace media to `oc_image` or `oc_pdf` with the `workspace://` link returned by the Workspace tool; the media tools authorise that link against the chat's Workspace access.

Inspect the montage and any dense or unusual pages at full size. Confirm:

- correct page count, order, orientation and physical size;
- no clipping, overlap, blank pages, stranded headings, broken tables, missing glyphs or low-resolution assets;
- readable hierarchy and contrast at intended viewing/print size;
- links, bookmarks, form fields and selectable text behave as required;
- confidential/redacted text is absent from extraction, metadata and attachments;
- facts, totals, dates, labels and page references match the source.

Open the final file with at least one independent renderer when the document is high value. Do not deliver solely because the generating command exited successfully.
