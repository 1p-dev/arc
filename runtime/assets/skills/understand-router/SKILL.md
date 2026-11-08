---
name: understand-router
description: "Router for reading, analysing, extracting, summarising, transcribing or answering questions about an input: PDF, PowerPoint, Office document, image, screenshot, audio, web page, dataset or uploaded file bundle. Selects the format-aware reader instead of treating binary bytes as text."
tier: core
tags: [router, understand, analyse, read, extract, summarise, ocr, document, image, audio, webpage, dataset]
metadata:
  player-one:
    summary: "Router for reading, analyzing, summarizing, extracting text from, transcribing or answering questions about an input: PDF, PowerPoint, Word or Excel file, image or screenshot (OCR), audio, web page, dataset or uploaded files. Maps the input type to the format-aware reader (`pdf`, `presentations`, `markitdown`, `jina-reader`, `attachment`); creating or editing documents stays with `pdf`, `presentations` or `editing-documents`."
    emoji: "🔎"
disable-model-invocation: true
---

# Understand an input

Load the matching route. Binary files are not plain text; use the format-aware reader.

| Input | Load or use |
|---|---|
| PDF | `pdf` |
| PowerPoint / `.pptx` | `presentations` |
| Word, Excel, EPUB, Outlook message or other Office document | `markitdown` |
| Screenshot or image already visible in the conversation | Analyse it directly |
| Image at a path or URL | The image-viewing tool; OCR only when exact text is needed |
| Audio or voice file | The transcription capability surfaced by `context_search` |
| Web page or URL | `jina-reader` or `web-tools` |
| Plain text, Markdown, source, config, small CSV/JSON | Read it directly |
| Large spreadsheet, CSV, database or computation-heavy dataset | A coding/data-analysis worker or script |
| Mixed files or an archive with unclear intent | `attachment` |

Use deterministic extraction for exact text and visual analysis for layout, figures and charts. Do both when the answer depends on both. This router is the read side; creation and editing remain with `pdf`, `presentations`, or `editing-documents`.
