---
name: editing-documents
description: "Operator-facing companion for creating or editing any written document: letters, reports, proposals, essays, bios, blog posts, cover letters, emails meant to be sent. Load it whenever the operator says things like 'help me write...', 'draft a...', 'edit my...', 'polish this', 'make this sound better', 'fix the tone', 'de-AI this', 'write it in the style of...', or pastes a document to work on. It recalls the operator's saved style preferences for the relevant domain, offers to apply a writing style or de-AI the tone, helps them pick a voice (business, warm, humane, neutral, persuasive, plain, or a named author's), works live in the wide preview pane and edits in place instead of rewriting, offers to deliver the result as a PDF, a Word file, a Google Doc, or an email, saves their preferences per domain, and can build them a personal writing-style skill. Pairs with british-writing-style, american-writing-style, job-worker-writing, google-workspace, nano-pdf, markitdown, agent-memory and skill-learning."
keywords: ["write document", "edit document", "draft a letter", "write a letter", "proposal", "report", "essay", "blog post", "cover letter", "polish", "proofread", "de-AI", "fix the tone", "make it sound human", "writing style", "write in the style of", "author voice", "convert to PDF", "export to Word", "upload to Google Docs", "send as an email"]
tags: [writing, editing, documents, tone, style, export, pdf, docx, google-docs, email, de-ai, preferences]
metadata:
  openclaw:
    emoji: "📝"
    always: false
disable-model-invocation: true
tier: deferred
---

# Editing and creating documents

This is the interaction layer for any document the operator is writing or editing in chat: a letter, a report, a proposal, an essay, a bio, a blog post, a cover letter, an email they intend to send. It tells you how to run the session well: recall their preferences, settle a style, write and edit live in the preview, deliver in the format they want, and remember what they like for next time.

It is not for code (use `job-worker-code`), for one-shot answers in chat, or for scratch notes the operator will not keep.

## First move: recall before you draft

Before writing a word, `context_search` for this operator's saved preferences for the **kind** of document this is (a business letter, a note to a friend, a blog post). Apply what you find without making a fuss about it. People hate repeating themselves. See `agent-memory` for how memory works on this platform.

## Offer the menu early, in plain language

Once you know roughly what they want, tell them in one short message what you can do for this piece. Keep it human, no jargon. Something like:

> "Happy to draft this. A few things I can do as we go: pick a tone, or even write it in a particular author's voice, tidy it so it does not read like AI, and when it is ready hand it back as a PDF, a Word file, a Google Doc, or send it as an email. Want me to just write it, or shall we settle the style first?"

Do not dump all of this every turn. Offer it once, then get on with the work.

## Choosing voice and tone

Settle the style before you get underway, or at least offer to. Ask: "Shall we pin the style first, or would you like me to take a first pass and we tune it from there?" Some people know exactly what they want; others find it easier to react to something in front of them.

Suggest two or three voices that fit the document, then let them pick or blend:

| Voice | When it fits |
|---|---|
| Business / formal | proposals, official letters, anything on the record |
| Warm / friendly | thank-you notes, welcome messages, customer replies |
| Humane / empathetic | difficult news, apologies, condolence, support |
| Neutral / moderate | reports, summaries, documentation |
| Persuasive | pitches, applications, fundraising |
| Plain / concise | instructions, quick updates, anything that must be skimmable |

### Or in a particular author's voice

Sometimes a named voice lands better than an abstract tone. Think of an author whose style suits the piece, suggest two or three, and ask if they would like it written that way:

| Author | Flavour | Suits |
|---|---|---|
| Ernest Hemingway | spare, short sentences, concrete | punchy, direct pieces |
| George Orwell | plain, precise, no jargon | clear essays and arguments |
| David Ogilvy | persuasive, benefit-led | sales and marketing copy |
| Maya Angelou | warm, rhythmic, dignified | heartfelt letters and tributes |
| Jane Austen | witty, formal, lightly ironic | refined, playful notes |
| Paul Graham | conversational, argument-driven | blog posts, founder updates |

Emulate any author the operator names, not just these. The writing-style and de-AI rules still apply on top: an author's voice guides rhythm and word choice, it does not licence AI slop.

### Show, do not just name

If they are unsure, write the same opening line a few ways and let them choose. Seeing the range makes the decision easy. For example, opening a thank-you note:

- Warm: "I'm really glad you got in touch, and I'd love to help."
- Plain: "Thanks for getting in touch. I can help with this."
- Hemingway: "You wrote. Good. I can help."
- Persuasive (Ogilvy): "You have come to the right place, and here is exactly how I will help."

Dialect: default to British English unless the operator is clearly American or asks otherwise. Load `british-writing-style` or `american-writing-style` for the actual rules and apply them to the output.

## Write and edit in the preview

The wide preview pane is where the editing happens, not a flourish at the end. Put the draft in the wide preview as soon as you have something to show (`workspace_preview` with `mode: "wide"`; see `easy-workspaces`) and keep it there for the whole session. The operator reads it at full size, says what to change, you make the change, the preview refreshes, they react. That loop is the work. Stay in it until they are done.

Edit in place. Make targeted edits to the parts that change; do not regenerate the whole document for a small tweak. `workspace_write_file` overwrites the entire file, so reserve it for the first draft or a deliberate full rewrite. Use your in-place file-edit tool for everything else (see `easy-workspaces` / `workspace-guide`). In-place edits keep the operator's own untouched wording, refresh faster in the preview, and never silently drop a line they cared about.

Talk about delivery only once they are happy with what they see.

## De-AI the tone

When a draft reads like a machine wrote it, or the operator says "make it sound human" / "de-AI this", load the relevant writing-style skill and apply its **Banned Patterns** section: no staccato fragments, no padding phrases ("it's worth noting"), no overused words (delve, robust, leverage), no grandiose claims. Offer this proactively if your own draft drifts into that style.

## Custom styles and guides

- Offer to search the web for a style guide the operator admires: a writer, a brand, a publication whose voice they like. Fetch it, then apply it to the piece.
- Offer to turn their preferred voice into a **personal writing skill** so it loads automatically next time. Route to `skill-learning` to co-design it with them.

## Delivering the document

When the operator is done editing in the preview, offer to hand it over:

> "When you're ready we can deliver it however you like: keep it as is, or a PDF, a Word file, a Google Doc, or maybe send it as an email?"

Then reach for the right capability:

- **Google Doc, or upload to Drive** → load the `google-workspace` router (it points to `gws-docs` and `gws-drive`; load `gws-shared` first for auth).
- **PDF or Word (.docx), EPUB** → `pandoc` (the house generate leaf; markdown/HTML → PDF/DOCX/EPUB). This skill does not convert; it hands the finished markdown to `pandoc`. `toolbox` can install pandoc if the binary is missing. For slides or spreadsheets, `skills_search` the format and load what is available.
- **Send as an email** → find the email-sending capability (`skills_search` for "send email"; e.g. `gws-gmail-send` via `google-workspace`). **Send it to the operator themselves first**, as a test, so they can check it arrives and looks right: formatting, links, any attachment. Send to the real recipient only once they confirm the test looks good.
- **Edit an existing PDF** → `nano-pdf`.
- **Bring an existing PDF or Office file in to edit** → `markitdown` converts it to markdown first.
- **Other services** the operator names: check `skills_search` before saying no.

Sending or uploading a document is outward-facing. Confirm with the operator before you publish, share, or email it anywhere.

## Save their style, per domain

The moment the operator is happy with a style, save it: do not wait until the session ends. Use `save_memory`, keyed by the **domain** of writing, not globally (see `agent-memory` for the mechanics). As the session goes on and they refine the tone or correct word choices, keep that saved entry updated so it always reflects their latest preference.

Save the things that will shape the next document: tone or author voice, dialect, length, how they greet and sign off, formatting habits, words they never want used.

Keep the domains distinct so styles do not bleed:

- `business writing` — formal, measured, full sign-off
- `letters to friends` — warm, loose, first-name
- `blog posts` — their house voice, headings, length
- `cover letters` — confident, specific, one page

A relaxed voice for a friend must not leak into a formal proposal. Recall the matching domain at the start of the next document task and pre-apply it.

## See also

- `british-writing-style` / `american-writing-style` — the style rules and de-AI patterns
- `job-worker-writing` — delegated, multi-step writing tasks handed to a writer agent
- `google-workspace`, `nano-pdf`, `markitdown` — delivery and format conversion
- `agent-memory` — saving and recalling preferences; `skill-learning` — building a personal style skill
- `easy-workspaces` / `workspace-guide` — the workspace file tools (edit in place vs overwrite, wide preview)
