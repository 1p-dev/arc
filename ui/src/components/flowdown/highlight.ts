// ---------------------------------------------------------------------------
// Inline markdown + keyword-chip highlighter
// ---------------------------------------------------------------------------
//
// Takes a line of flowdown body text and returns HTML with:
//   - Flowdown keyword chips (GOTO, RUN FLOW, STOP, etc.) as clickable spans
//   - Standard inline markdown: **bold**, *italic*, `code`, [text](url)
//
// Block-level markdown (headers, lists, blockquotes) is handled by the block
// parser at a higher level. This function only deals with inline content.
//
// The returned HTML is safe to inject via dangerouslySetInnerHTML -- user
// input is HTML-escaped first, and all regex replacements only emit
// controlled markup.

export interface HighlightContext {
  /** Lowercased step names in the current flow, used to mark GOTO chips clickable. */
  stepNames: Set<string>;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Convert a string of flowdown inline content into HTML.
 *
 * Order matters:
 *   1. HTML escape
 *   2. Keyword chips (consume **MARKER** and backtick identifiers)
 *   3. Remaining bold / italic / code / link markdown
 *
 * The keyword-chip pass comes before generic bold/italic because it uses the
 * same ** markers -- we want "RUN FLOW: `foo`" to become a chip, not
 * "<strong>RUN FLOW:</strong> `foo`".
 */
export function highlight(text: string, ctx: HighlightContext): string {
  let h = escapeHtml(text);

  // --- Flowdown keyword chips ---
  // GOTO <step name> -- target runs to end of line or sentence punctuation
  h = h.replace(/\*\*(GOTO)\*\*\s+(.+?)(?=$|<|\.\s|\.$|,\s)/gi, (_m, _kw, rawTarget) => {
    const target = rawTarget.replace(/\.$/, "").trim();
    const exists = ctx.stepNames.has(target.toLowerCase());
    const escTarget = escapeHtml(target);
    return `<span class="fk fk-goto${exists ? " fk-clickable" : ""}" data-goto="${escTarget}">GOTO ${escTarget}</span>`;
  });

  // RUN FLOW: `name`
  h = h.replace(
    /\*\*(RUN\s+FLOW:)\*\*\s*`([^`]+)`/gi,
    (_m, _kw, name) =>
      `<span class="fk fk-runflow fk-clickable" data-runflow="${escapeHtml(name)}">RUN FLOW: ${escapeHtml(name)}</span>`,
  );

  // RUN SKILL: `name`
  h = h.replace(
    /\*\*(RUN\s+SKILL:)\*\*\s*`([^`]+)`/gi,
    (_m, _kw, name) =>
      `<span class="fk fk-runskill">RUN SKILL: ${escapeHtml(name)}</span>`,
  );

  // RUN JOB: and ASK OPERATOR:
  h = h.replace(/\*\*(RUN\s+JOB:)\*\*/gi, '<span class="fk fk-runjob">RUN JOB:</span>');
  h = h.replace(/\*\*(ASK\s+OPERATOR:)\*\*/gi, '<span class="fk fk-ask">ASK OPERATOR:</span>');

  // Terminal + control keywords
  h = h.replace(/\*\*STOP\*\*/g, '<span class="fk fk-stop">STOP</span>');
  h = h.replace(/\*\*RETURN\*\*/g, '<span class="fk fk-return">RETURN</span>');
  h = h.replace(/\*\*WAIT\*\*/g, '<span class="fk fk-wait">WAIT</span>');
  h = h.replace(/\*\*RETRY\*\*/g, '<span class="fk fk-retry">RETRY</span>');
  h = h.replace(/\*\*IF\*\*/g, '<span class="fk fk-if">IF</span>');
  h = h.replace(/\*\*ELSE\s+IF\*\*/g, '<span class="fk fk-else">ELSE IF</span>');
  h = h.replace(/\*\*ELSE\*\*/g, '<span class="fk fk-else">ELSE</span>');

  // Error handlers
  h = h.replace(/\*\*(ON\s+ERROR:)\*\*/gi, '<span class="fk fk-onerror">ON ERROR:</span>');
  h = h.replace(/\*\*(ON\s+TIMEOUT:)\*\*/gi, '<span class="fk fk-ontimeout">ON TIMEOUT:</span>');

  // --- Standard inline markdown (what remains after keyword chips) ---

  // Links: [text](url) -- do before bold/italic so brackets don't get mangled
  h = h.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    (_m, label, url) =>
      `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`,
  );

  // Bold: **text** -- remaining ** pairs not claimed by keyword chips
  h = h.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");

  // Italic: *text* -- single * pairs, content non-empty and not starting/ending with space
  h = h.replace(/(^|[^*\w])\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*(?![*\w])/g, "$1<em>$2</em>");

  // Inline code: `text` -- standard backtick spans
  h = h.replace(/`([^`\n]+)`/g, '<code class="fc-code">$1</code>');

  return h;
}
