---
name: pdf-read
description: "Read and analyse PDFs reliably, including visual pages, tables and scanned documents. Uses the native PDF analysis tool for semantic/visual understanding, deterministic extraction when exact text matters, and OCR only when needed."
parent: pdf
tier: deferred
tags: [pdf, read, analyse, extract, ocr, tables]
metadata:
  player-one:
    emoji: "🔎"
disable-model-invocation: true
---

# Read a PDF

Choose the evidence path that matches the question:

- Use the native `oc_pdf` tool when meaning, layout, figures, diagrams, handwriting, or page context matters.
- Use `markitdown` or `pdftotext -layout` for deterministic text extraction, quoting, search, and large-document chunking.
- Use `player-one-docs pdf inspect file.pdf --json` for metadata, page sizes, encryption state and form-field inventory.
- For image-only pages, make a new searchable copy with `ocrmypdf --skip-text input.pdf output-ocr.pdf`, then extract. Preserve the original.

Do not infer a chart from extracted text alone. Render relevant pages and inspect them visually. For precise numbers, names, clauses or citations, verify against the page image and report the page number. Treat OCR output as uncertain evidence.

Large PDFs should be processed by page range or section. Do not dump the complete extraction into context when the question only needs part of it.
