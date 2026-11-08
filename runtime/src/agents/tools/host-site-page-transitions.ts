/**
 * Moving between the pages of a hosted site swaps whole documents. Inside the
 * preview pane's frame the browser paints nothing between the old page and
 * the new one, so every link click blinks the pane. A same-origin view
 * transition keeps the old page on screen until the new one is ready and
 * crossfades to it; with reduced motion the swap is instant, still without
 * the empty frame. Both pages must opt in, so every HTML page a mount serves
 * carries the rule.
 */
export const PAGE_TRANSITIONS_STYLE =
  '<style data-player-one="page-transitions">@view-transition{navigation:auto}' +
  "@media (prefers-reduced-motion:reduce){::view-transition-group(*),::view-transition-old(*),::view-transition-new(*){animation:none!important}}</style>";

const HEAD_OPEN = /<head(?:\s[^>]*)?>/i;

/**
 * The page with the transition rule as the first thing in its head. A page
 * with no `<head>` tag is served unchanged: anything put before its first tag
 * could land ahead of the doctype and switch the page to quirks mode.
 */
export function withPageTransitions(html: Buffer): Buffer {
  const text = html.toString("utf8");
  const match = HEAD_OPEN.exec(text);
  if (!match) {
    return html;
  }
  const at = match.index + match[0].length;
  return Buffer.from(text.slice(0, at) + PAGE_TRANSITIONS_STYLE + text.slice(at), "utf8");
}
