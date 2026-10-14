---
name: pandoc
description: "Convert Markdown or HTML into PDF, DOCX, EPUB, ODT or standalone HTML with the image-baked Pandoc toolchain. Uses customer/job-specific styles and reference documents rather than a platform house stylesheet."
tier: deferred
tags: [pandoc, convert, markdown, html, pdf, docx, epub, odt]
homepage: https://pandoc.org
metadata:
  player-one:
    emoji: "📄"
    requires:
      bins: ["pandoc"]
disable-model-invocation: true
---

# Pandoc conversion

Use Pandoc when the editable source is Markdown/HTML or when several document formats must share one source.

```bash
pandoc report.md --standalone --pdf-engine=weasyprint --css report.css -o report.pdf
pandoc report.md --reference-doc customer-template.docx -o report.docx
pandoc report.md --metadata title="Report title" -o report.epub
```

Use the customer's reference document or a stylesheet created for the job. There is no Player One house stylesheet. Resolve linked assets relative to the source directory, verify required fonts with `fc-match`, and keep the source and styles as the editable master.

WeasyPrint may emit harmless unsupported-CSS warnings while returning success. Conversely, a zero exit code does not prove good layout. For PDF output load `pdf-qa`, render all pages and inspect them. Use `markitdown` for the opposite direction: reading a binary file into Markdown.
