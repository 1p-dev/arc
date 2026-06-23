---
name: understand-router
description: "Routes any 'make sense of this input' request to the right reader or analyser -- the READ side only. Use whenever the operator gives you something to read, analyse, extract from, summarise, transcribe, OCR, or answer questions about -- a PDF / Word / Excel / PowerPoint doc, a screenshot or photo, a pasted image, an audio or voice file, a web page or URL, a CSV / dataset, or a pile of uploaded files. The #1 job: don't try to read a binary file's raw bytes -- get it into markdown first (markitdown), and analyse an image you can already see directly. Load this first; it names the skill or tool to use next. (This is the input side. To GENERATE/export a document OUT -- markdown/HTML -> PDF/DOCX/EPUB -- use pandoc. To EDIT an existing PDF, use nano-pdf.)"
tier: core
tags: [understand, analyse, read, extract, summarise, ocr, transcribe, vision, pdf, document, spreadsheet, image, screenshot, audio, webpage, dataset, input, routing, map]
metadata:
  openclaw:
    emoji: "🔎"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The map for making sense of an input the user gives you. Load-on-demand router (not force-loaded), reached from nano-common-router.
---

# Understand Router — make sense of an input

A thin map for "read / analyse / extract from / summarise this thing." Get the input into a form you can reason over, then analyse it. Load the named skill (or use the named tool) and stop here; this router holds none of their steps.

## The rule that fixes the common failure

**Don't try to read a binary file's raw bytes** (PDF, Word, Excel, PowerPoint, `.msg`, image) -- you get garbage. Convert it to Markdown with `markitdown` first, then read the output. And **an image you can already see** (a pasted screenshot or shared photo) you analyse **directly** -- don't ask the user to describe it, and don't convert it.

## Route by what the input is

| The input | Use |
|---|---|
| A screenshot / photo / image already in the conversation | You can see it -- analyse directly. For an image at a path or URL, use the `image` tool |
| A document file -- PDF, Word, Excel, PowerPoint, `.msg`, EPub, HTML | `markitdown` (-> Markdown; OCR for scanned pages, tables for spreadsheets) |
| An audio / voice file to transcribe | `openai-whisper-api` (or `markitdown`'s audio path) |
| A web page or URL to read | `jina-reader` (clean Markdown) or `web-tools` (fetch / scrape) |
| Plain text already -- `.txt`, `.md`, source, config, small CSV/JSON | Just read it; no conversion |
| A dataset to compute over -- large CSV / Excel / SQL | Small: read inline. Real analysis: `claw-code` (run a script) or split into a job |
| A pile of uploaded files / an archive, intent unclear | `attachment` -- it sizes them up and works out what they want |

## Not this

- **Editing** a PDF (not reading it) -> `nano-pdf`. This router is read-only extraction.
- **Generating** an image or video -> `media-production-router`. This is the input side, not the output side.
- **Generating / exporting a document OUT** (markdown / HTML -> PDF / DOCX / EPUB) -> `pandoc`. This router is the read-in side, not the document-output side.
