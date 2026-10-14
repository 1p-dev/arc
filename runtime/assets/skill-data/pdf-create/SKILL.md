---
name: pdf-create
description: "Create a new, polished PDF while retaining an editable source. Selects HTML/CSS plus WeasyPrint, Markdown plus Pandoc, or programmatic PDF generation according to the document, then hands off to PDF visual QA."
parent: pdf
tier: deferred
tags: [pdf, create, report, print, html, css, markdown, weasyprint, pandoc]
metadata:
  player-one:
    emoji: "🧾"
disable-model-invocation: true
---

# Create a PDF

Load `document-design` before building customer-facing pages. Keep the source, assets and output together.

| Source and need | Primary route |
|---|---|
| Designed report, brochure, proposal, one-pager, or repeatable branded pages | HTML/CSS rendered with `weasyprint` |
| Structured prose already in Markdown, with DOCX/EPUB variants likely | `pandoc` with a job-specific stylesheet or reference document |
| Interactive forms, drawing primitives, or generated pages that need direct PDF control | Python with ReportLab/pypdf |
| Existing authored Office document whose layout should be retained | Headless LibreOffice export; do not rebuild it unnecessarily |

Set the physical page size and margins explicitly. Embed or select fonts that exist in the runtime (`fc-match "Font Name"`). Use print CSS for page breaks, running headers/footers and overflow rather than patching the finished PDF.

Examples:

```bash
weasyprint report.html report.pdf
pandoc report.md --standalone --pdf-engine=weasyprint --css report.css -o report.pdf
```

Never use a fixed platform stylesheet as the default. Use the customer's template/brand or create a direction for this document. Load `pdf-qa` and render every page before delivery.
