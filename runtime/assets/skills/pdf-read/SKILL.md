---
name: pdf-read
description: "Read and analyse PDFs reliably, including visual pages, tables and scanned documents. Uses the native PDF analysis tool for semantic/visual understanding, deterministic extraction when exact text matters, and OCR only when needed."
parent: pdf
tier: deferred
tags: [pdf, read, analyse, extract, ocr, tables]
metadata:
  player-one:
    emoji: "🔎"
    summary: "Reading and analysing a PDF reliably: the native oc_pdf tool when meaning, layout, figures or handwriting matter; markitdown or pdftotext for exact text, quoting, search and large documents in chunks; player-one-docs pdf inspect for metadata, page sizes, encryption and form fields; and OCR with ocrmypdf for scanned pages, keeping the original. Checks charts and precise numbers against the rendered page and cites page numbers. Applies when asked to read, summarise, extract from or answer questions about a PDF, including tables and scanned documents. Making or editing PDFs is the pdf router."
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
