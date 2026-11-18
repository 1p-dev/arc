/**
 * Two things the preview pane used to do to a hosted page from outside, done
 * by the server now that the page is on an origin of its own (1p-dev/arc#61)
 * and the pane can no longer reach into its document:
 *
 * - **The viewport.** iOS Safari lays out a page with no viewport tag at about
 *   980 CSS pixels, so it overflowed the narrow pane and wobbled sideways. A
 *   page without one is given `width=device-width, initial-scale=1`.
 * - **Where the page is.** A page tab tells the agent which page of the site
 *   the person moved on to and brings the tab back there after a reload
 *   (panels, phase 2). The pane read that from the frame's location, which
 *   another origin's frame keeps to itself, so the page now says it: one line
 *   posts its own path to the window framing it, and only when it is framed.
 *   The pane takes it only from its own frame and only inside the same site.
 */

/**
 * The message a framed hosted page posts with its path. The UI's copy is
 * `ui/src/lib/hosted-page-location.ts`, pinned by the parity test beside this
 * module.
 */
export const HOSTED_PAGE_LOCATION_CHANNEL = "player-one:hosted-page-location";

const HEAD_OPEN = /<head(?:\s[^>]*)?>/i;
const VIEWPORT_TAG = /<meta\b[^>]*\bname\s*=\s*["']?viewport\b/i;

export const DEVICE_VIEWPORT_TAG = '<meta name="viewport" content="width=device-width, initial-scale=1">';

export const LOCATION_REPORT_SCRIPT =
  '<script data-player-one="location">(function(){try{if(window.parent!==window){window.parent.postMessage(' +
  `{channel:${JSON.stringify(HOSTED_PAGE_LOCATION_CHANNEL)},location:location.pathname+location.search+location.hash},"*")` +
  "}}catch(e){}})();</script>";

/**
 * The page with the location report, and the viewport tag when it has none,
 * right after its `<head>`. A page with no `<head>` tag is served unchanged,
 * for the reason page transitions give: anything put before its first tag
 * could land ahead of the doctype.
 */
export function withHostedPageHead(html: Buffer): Buffer {
  const text = html.toString("utf8");
  const match = HEAD_OPEN.exec(text);
  if (!match) {
    return html;
  }
  const at = match.index + match[0].length;
  const viewport = VIEWPORT_TAG.test(text) ? "" : DEVICE_VIEWPORT_TAG;
  return Buffer.from(text.slice(0, at) + viewport + LOCATION_REPORT_SCRIPT + text.slice(at), "utf8");
}
