---
name: pdf-edit
description: "Edit or transform an existing PDF: merge, split, reorder, rotate, overlay, watermark, repair, or perform careful redaction. Uses deterministic local tools first and preserves the original."
parent: pdf
tier: deferred
tags: [pdf, edit, merge, split, rotate, watermark, redact, overlay]
metadata:
  player-one:
    emoji: "🛠️"
disable-model-invocation: true
---

# Edit a PDF

Always write to a new output path. Use `player-one-docs` for deterministic operations:

```bash
player-one-docs pdf merge combined.pdf first.pdf second.pdf
player-one-docs pdf split input.pdf pages/
player-one-docs pdf rotate input.pdf 90 rotated.pdf
player-one-docs pdf overlay input.pdf overlay.pdf output.pdf
player-one-docs pdf watermark input.pdf watermark.pdf output.pdf
qpdf --check output.pdf
```

Where `player-one-docs` is not on PATH, `qpdf` and Ghostscript cover merge, split, rotate and overlay between them, and `pdfinfo` confirms the result. Its absence limits which operations are deterministic; it does not mean PDF editing is unavailable on the host.

Prefer changing and re-exporting the editable source when one exists. PDF text is positioned drawing data, not a word-processing model; arbitrary reflow edits to an exported file are often destructive. An optional specialist tool may be installed into the persistent tool area for model-driven local edits, but its output still requires the same QA.

A white rectangle or overlay is not secure redaction: hidden text can remain selectable or recoverable. For sensitive redaction, remove the underlying objects with a suitable specialist tool or rasterise the affected pages and rebuild them, then verify extraction no longer contains the material.

After any operation, load `pdf-qa` and compare the rendered output with the original where preservation was intended.
