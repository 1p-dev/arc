---
name: pdf-forms
description: "Inspect, fill and verify AcroForm fields, or create form-capable PDFs. Distinguishes interactive fields from visual blanks and checks appearances after filling."
parent: pdf
tier: deferred
tags: [pdf, forms, acroform, fill, fields]
metadata:
  openclaw:
    emoji: "🧩"
disable-model-invocation: true
---

# PDF forms

First inspect the field model:

```bash
easy-docs pdf fields form.pdf --json
```

Fill by field name from a JSON object and write a new PDF:

```bash
easy-docs pdf fill form.pdf values.json completed.pdf
```

A page that looks like a form may contain no interactive fields. In that case, create a precisely positioned overlay PDF and use `easy-docs pdf overlay`, or rebuild from the editable source. Do not guess coordinates without rendering the page.

Field values and visible appearances can diverge between viewers. Render the completed file with `easy-docs pdf render`, inspect it, and retain a flattened delivery copy when interoperability matters. Keep an unflattened copy if later editing is required.
