---
name: editing-documents
description: "Router for drafting or editing written documents in chat: letters, reports, proposals, articles, CVs, emails and similar prose. Recalls the operator's relevant writing preferences, keeps the editable source open in a tab beside the chat, and routes final delivery to PDF, PowerPoint, Office, Google Workspace or email capabilities."
keywords: [write document, edit document, draft, report, proposal, letter, article, cv, proofread, polish, writing style, export]
tags: [router, writing, editing, documents, tone, preview, delivery]
metadata:
  player-one:
    emoji: "📝"
    summary: "Writing, drafting, editing, rewriting, proofreading or polishing a document with the operator: a letter, report, proposal, article, essay, CV or resume, or other prose. Recalls their writing preferences and voice, keeps the editable source open in a tab beside the chat with targeted edits, then routes delivery: PDF (pdf), slides (presentations), DOCX, EPUB or HTML (pandoc), a Google Doc (google-workspace), reading an uploaded Office file (understand-router). Owns the writing loop, not file conversion; an email to draft and send is email-send."
disable-model-invocation: true
tier: deferred
---

# Written-document router

This skill owns the collaborative writing loop, not binary file conversion.

1. Search memory for preferences that match this writing domain. Keep business, personal, marketing and other voices separate.
2. If audience, purpose or required facts are unclear enough to change the result, resolve them before committing to a draft.
3. Keep the editable source open in a `panels` `file` tab beside the chat (on other channels, link it). Preserve the operator's wording with targeted edits rather than replacing the whole file for every change.
4. Apply the relevant writing-style skill. Save a stable preference when the operator clearly approves it.
5. Once the content is approved, route delivery:

| Output | Load |
|---|---|
| Polished PDF | `pdf` |
| PowerPoint deck | `presentations` |
| DOCX, EPUB, ODT or HTML from Markdown | `pandoc` |
| Google Doc or Drive file | `google-workspace` |
| Email | the matching communication/email router |
| Read an uploaded Office file into editable text | `understand-router` |

Uploading, sharing, publishing or sending is outward-facing. Confirm the destination and recipient before acting. Keep the editable source alongside exported files.
