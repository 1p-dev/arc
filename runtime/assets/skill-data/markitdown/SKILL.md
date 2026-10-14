---
name: markitdown
description: "Convert binary Office and document files into Markdown for analysis. Use for DOCX, XLSX, PPTX, PDF, HTML and related files when deterministic text/tables are needed; the runtime already includes the command."
tier: deferred
tags: [document, read, extract, markdown, office, pdf, pptx, docx, xlsx]
homepage: https://github.com/microsoft/markitdown
metadata:
  player-one:
    emoji: "📑"
    requires:
      bins: ["markitdown"]
disable-model-invocation: true
---

# MarkItDown extraction

The image-baked command is the deterministic bridge from binary documents to text:

```bash
markitdown input.docx -o extracted.md
markitdown presentation.pptx -o slides.md
```

Write large results to a file and read only the relevant sections. Preserve the original file. For PDFs or presentations where layout, diagrams or charts matter, extraction is only one evidence source: load `pdf-read` or `presentation-qa` and inspect rendered pages as well.

If a specialised format is unsupported, install the self-contained specialist into the persistent tool area rather than modifying the base environment. Do not reinstall MarkItDown at runtime; it is part of the image contract.
