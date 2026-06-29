---
name: docs-generator
parent: docs-core
description: "Code-built documents from data — PDF/PPTX/XLSX/DOCX, programmatic charts and templated output — and the silent-failure traps each library hides."
metadata: {"openclaw": {"emoji": "📄", "always": false}}
disable-model-invocation: true
---

# Docs generator

Programmatic document territory: formats built from data with code. For plain Markdown/HTML → PDF/DOCX/EPUB, `pandoc` is still the house default and `nano-pdf` edits existing PDFs — don't reach for a library when a converter does it. The non-obvious below is what bites in production, not the API surface.

## PDF: the choice is paged-media vs JavaScript, not preference

The split is structural. WeasyPrint owns CSS Paged Media — running headers/footers, `@page` margin boxes, footnotes, `break-inside: avoid` — which browsers fundamentally cannot do. But it runs **no JavaScript**: any chart or table rendered client-side **fails silently**, producing a blank region with no error. It also lags on CSS Grid / some flexbox. So: server-rendered HTML with print CSS → WeasyPrint (8KB vs 60–125KB output, 200–400MB image, no Chromium). Templates that need JS/Grid → headless browser (Playwright over Puppeteer — Puppeteer ships no native ARM64 Linux Chrome, so Graviton/Apple-silicon CI hits `rosetta error`).

Browser PDF is only viable with a **warm page pool**: cold launch is 30–35ms of the render vs 2–3ms actual draw (~14x penalty). One browser handles ~5–10 parallel pages before degrading — beyond that, pool + crash-detect-and-restart loop, because pages leak memory until the process dies. WeasyPrint has no warm mode (fresh process per doc, ~227ms floor, ~4–5 PDFs/sec/core) — scale it horizontally instead.

For data reports with no HTML at all, `reportlab` / `fpdf2` draw directly. **Accessible/tagged PDF (PDF/UA): reportlab is the only mature path** — `tagged=1` covers ~95% automatically since v4; WeasyPrint's PDF/UA is best-effort and needs external validation.

## XLSX: the resave-strips-everything trap

- **Building fresh → `xlsxwriter`** (best chart/formatting support, `constant_memory=True` for streaming; it is write-only and **cannot read** files).
- **Injecting values into a `.xlsx` template → `openpyxl`** — but opening a template that contains charts/images/pivots and resaving **silently drops them**; openpyxl can't round-trip those objects. Keep template logic to the cells you write.
- openpyxl standard mode holds ~50x the file size in RAM (a 50MB file ≈ 2.5GB). For large output use `write_only=True` (append rows only, no random access); for large input `read_only=True`.

## PPTX: regenerate, never update in place

`python-pptx` has six native chart types — anything else (waterfall, funnel, Gantt, heatmap) is shape composition. `chart.replace_data()` **fails silently** on some chart types, so regenerate charts rather than patch them. Deep-copying slides between decks breaks every picture's relationship ID (re-add via `add_picture` from blobs); round-tripping a customer deck strips embedded video/SmartArt. Declaring a non-embedded font triggers silent substitution that reflows text — embed or use a PowerPoint-safe stack. No native PDF export.

## DOCX: tags-in-Word beats build-from-scratch

`docxtpl` (Jinja2 tags placed inside a real Word template) preserves all styling, headers/footers, and TOC for free and lets non-coders edit the template — far more robust than assembling with raw `python-docx`, which loses formatting fidelity. Use `RichText` for styling that depends on runtime logic.

## Charts and the headless conversion bridge

Matplotlib on a server: **force the `Agg` backend** (any GUI backend errors without X11); embed as **SVG/PDF vector** into the document, not PNG — rasterize only when the consumer demands it (150–200 DPI docs, 200–300 slides). Multi-font text only falls back cleanly since matplotlib 3.6.

When you must shell out to **LibreOffice** (`soffice --headless --convert-to`) for PPTX/DOCX→PDF: it is single-threaded and not thread-safe, and under concurrency **fails with empty stdout/stderr and no output file**. Give each process its own `-env:UserInstallation` profile dir and serialize, or run isolated instances behind a queue.

Go deeper: pdf4.dev's HTML-to-PDF benchmark (warm/cold + ARM64 numbers) and the WeasyPrint "Common Use Cases" docs for Paged Media patterns.
