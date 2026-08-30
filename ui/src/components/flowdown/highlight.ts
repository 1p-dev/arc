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
  /** Lowercased step name -> hub colour. GOTO chips targeting a hub get a
   *  matching coloured pill so the operator can visually link sources to
   *  the common destination. */
  hubColours?: Map<string, string>;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// RETRY helpers (v1.6)
// ---------------------------------------------------------------------------

/**
 * Format a retry delay in milliseconds into a compact, human-readable string.
 * Mirrors the helper suggested in V1.6-UI-HANDOFF.md so the rendering is
 * consistent everywhere RETRY information is surfaced.
 */
export function formatRetryDelay(delayMs: number | null | undefined): string | null {
  if (!delayMs) return null;
  if (delayMs < 60_000) return `${Math.round(delayMs / 1000)}s`;
  if (delayMs < 3_600_000) return `${Math.round(delayMs / 60_000)} min`;
  return `${Math.round(delayMs / 3_600_000)} hr`;
}

/**
 * Extract maxCount and delayMs from the trailing text of a RETRY line
 * (the part after `**RETRY**`) and return a chip label + tooltip.
 *
 * Kept in sync with the recognised delay forms in `easyclaw/src/flowdown/lib/parser.ts`:
 *   - "with a <N> <unit> gap|delay"
 *   - "<N> <unit>s apart"
 * Units: second, minute, hour.
 */
export function formatRetryLine(rest: string): { label: string; tooltip: string } {
  const trimmed = (rest || "").trim();

  // maxCount: prefer "<N> times"
  const countMatch =
    trimmed.match(/up\s+to\s+(\d+)\s*times?/i) ??
    trimmed.match(/(\d+)\s*times?/i);
  const maxCount = countMatch ? parseInt(countMatch[1], 10) : null;

  // delayMs: recognised forms
  let delayMs: number | null = null;
  const withMatch = trimmed.match(/with\s+a?\s*(\d+)[\s-]*(second|minute|hour)s?\s+(?:gap|delay)/i);
  if (withMatch) {
    delayMs = retryUnitToMs(parseInt(withMatch[1], 10), withMatch[2]);
  } else {
    const apartMatch = trimmed.match(/(\d+)[\s-]*(second|minute|hour)s?\s+apart/i);
    if (apartMatch) delayMs = retryUnitToMs(parseInt(apartMatch[1], 10), apartMatch[2]);
  }

  const delayText = formatRetryDelay(delayMs);
  const parts: string[] = ["RETRY"];
  if (maxCount !== null) parts.push(`up to ${maxCount}x`);
  if (delayText) parts.push(`⏱ ${delayText}`);

  const label = parts.join(" ");
  const tooltip = trimmed.length > 0 ? `RETRY ${trimmed}` : "RETRY";
  return { label, tooltip };
}

function retryUnitToMs(n: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u.startsWith("second")) return n * 1_000;
  if (u.startsWith("minute")) return n * 60_000;
  if (u.startsWith("hour")) return n * 3_600_000;
  return 0;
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
    const lower = target.toLowerCase();
    const exists = ctx.stepNames.has(lower);
    const hubColour = ctx.hubColours?.get(lower);
    const escTarget = escapeHtml(target);
    const styleAttr = hubColour
      ? ` style="background:${hubColour};color:#fff;border-color:${hubColour}"`
      : "";
    const hubClass = hubColour ? " fk-hub" : "";
    return `<span class="fk fk-goto${hubClass}${exists ? " fk-clickable" : ""}" data-goto="${escTarget}"${styleAttr}>GOTO ${escTarget}</span>`;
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
  // RETRY: v1.6 captures the full line so we can extract count + delay
  // and render them inline in the chip. Matches `**RETRY** up to 2 times
  // with a 10-minute gap` and the other recognised delay forms.
  h = h.replace(/\*\*RETRY\*\*([^\n<]*)/gi, (_m, rest) => {
    const { label, tooltip } = formatRetryLine(rest);
    return `<span class="fk fk-retry" title="${escapeHtml(tooltip)}">${escapeHtml(label)}</span>`;
  });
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
