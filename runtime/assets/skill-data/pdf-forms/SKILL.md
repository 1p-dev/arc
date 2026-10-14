---
name: pdf-forms
description: "Inspect, fill and verify AcroForm fields, or create form-capable PDFs. Distinguishes interactive fields from visual blanks and checks appearances after filling."
parent: pdf
tier: deferred
tags: [pdf, forms, acroform, fill, fields]
metadata:
  player-one:
    emoji: "🧩"
disable-model-invocation: true
---

# PDF forms

First inspect the field model:

```bash
player-one-docs pdf fields form.pdf --json
```

Fill by field name from a JSON object and write a new PDF:

```bash
player-one-docs pdf fill form.pdf values.json completed.pdf
```

Where `player-one-docs` is not on PATH, read and fill fields with whatever form-capable tool the host has (`pdftk`, or Python `pypdf`); with none available, fall through to the positioned-overlay route below and say the form was completed by overlay rather than by field, since the values will not be machine-readable.

A page that looks like a form may contain no interactive fields. In that case, create a precisely positioned overlay PDF and use `player-one-docs pdf overlay`, or rebuild from the editable source. Do not guess coordinates without rendering the page.

Field values and visible appearances can diverge between viewers. Render the completed file with `player-one-docs pdf render`, inspect it, and retain a flattened delivery copy when interoperability matters. Keep an unflattened copy if later editing is required.
