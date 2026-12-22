# Markdown previews render YAML frontmatter as a collapsible metadata block

Previewing any `.md` file (skills via SkillPreviewModal, workspace files) goes through the shared `ui/src/components/workspace/FileViewer.tsx` renderer, which passed raw file content straight to `ReactMarkdown`. Frontmatter was never stripped, so the leading `---` rendered as a stray horizontal rule with loose YAML text below it -- ugly.

Fix (preview branch only; the editable `MarkdownEditor` still shows raw source): `splitFrontmatter` peels the leading `---` ... `---` fence off, and a `FrontmatterBlock` renders it as a strict monospace, collapsible panel above the body. Collapsed by default with the file's name/title shown inline. It colourises each raw YAML line (key muted, value foreground) rather than re-parsing YAML, so nested blocks and lists survive intact with no js-yaml/gray-matter dependency added.

Reusable facts:
- `FileViewer.tsx` is the ONE renderer for all previewed markdown -- fix markdown-preview presentation there, not per-surface.
- Frontmatter is stripped server-side for template ROLE bodies (plugin `parseFrontmatter`), but raw SKILL.md / workspace `.md` previews arrive with frontmatter intact, so the client has to handle it.
- `splitFrontmatter` handles leading BOM, CRLF, missing-closing-fence (renders as-is), and an empty `--- / ---` (treated as no frontmatter).
