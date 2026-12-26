import type { ComponentPropsWithoutRef } from "react";
import type { Components } from "react-markdown";

/** Whether a link leaves this site for another one on the web: `mailto:`, a page of the app and a `#` anchor don't. */
function leavesThisSite(href: string): boolean {
  try {
    const url = new URL(href, window.location.href);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin !== window.location.origin;
  } catch {
    return false;
  }
}

function MarkdownLink({ node: _node, href, children, ...props }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const newTab = href && leavesThisSite(href) ? { target: "_blank", rel: "noopener noreferrer" } : {};
  return (
    <a {...props} href={href} {...newTab}>
      {children}
    </a>
  );
}

/**
 * The `components` for a plain `ReactMarkdown`: a link to another site opens in a new tab, as it does in chat, and the
 * page stays where it is. Every other link behaves as the browser has it. One constant, so passing it never makes
 * `ReactMarkdown` draw again.
 */
export const OUTSIDE_LINK_COMPONENTS: Components = { a: MarkdownLink };
