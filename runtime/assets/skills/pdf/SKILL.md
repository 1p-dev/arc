---
name: pdf
description: "Router for any PDF task: read or analyse a PDF, create a polished PDF, edit pages or content, merge/split/rotate, OCR a scan, fill or inspect forms, redact safely, or validate and visually review a finished PDF. Load this router first for .pdf work; it selects the hidden task skill and the built-in tools."
tier: deferred
tags: [router, pdf, document, create, edit, read, ocr, forms, validate, design]
metadata:
  player-one:
    summary: "Router for any PDF task: read, summarize, compare or extract text and tables from a PDF, OCR a scan, create or export a PDF from text, Markdown, HTML or data, merge, split, rotate, watermark or redact one, fill or create form fields, and check the rendered pages before delivery. Maps the request to `pdf-read` and the hidden skills `pdf-create` (with `document-design`), `pdf-edit`, `pdf-forms` and `pdf-qa`; Office files to Markdown is `markitdown`, DOCX or EPUB conversion is `pandoc`. Slide decks are `presentations`."
    emoji: "📄"
disable-model-invocation: true
---

# PDF router

Pick the smallest matching child skill, load it with `skills_load`, and follow it. Combine rows when the job spans them.

| Intent | Load |
|---|---|
| Read, summarise, compare, extract text/tables, inspect charts, or OCR | `pdf-read` |
| Create a new PDF from prose, data, Markdown, HTML, or a supplied template | `pdf-create` and `document-design` |
| Merge, split, rotate, reorder, overlay, watermark, redact, or alter an existing PDF | `pdf-edit` |
| Inspect, fill, flatten, or create interactive form fields | `pdf-forms` |
| Check structure, rendering, clipping, page order, fonts, links, or final quality | `pdf-qa` |
| Convert general Office files to readable Markdown | `markitdown` |
| Convert Markdown/HTML to DOCX, EPUB, ODT, or HTML as well as PDF | `pandoc` |

For customer-facing work, the customer's template, brand assets and references take precedence. Player One has no default house palette or page layout. If no visual direction exists, `document-design` derives one from the audience and content rather than borrowing Player One's interface styling.

Keep the editable source beside the PDF. Never overwrite the only copy of an uploaded original. Before delivery, load `pdf-qa`; a successful conversion is not proof that the pages look right.
