import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { classifyMarkdownLink } from "@/components/workspace/resolveMarkdownLink";
import { splitFrontmatter } from "@/lib/markdown-frontmatter";
import { markLongBlocks } from "@/lib/print-document";
import { parseWorkspaceHref, WORKSPACE_LINK_PREFIX } from "@/lib/workspace-link";

/**
 * Where a Markdown file's pictures come from: its folder, and the signed links the preview draws them with.
 * `resolveAssetUrl` signs a path in the file's own workspace; a `workspace://` picture can name another
 * workspace, so `resolveWorkspaceFileUrl` signs a file in the workspace the link names.
 */
export type PrintAssets = {
  baseDir: string;
  resolveAssetUrl: (path: string) => Promise<string>;
  resolveWorkspaceFileUrl?: (workspaceId: string, path: string) => Promise<string>;
};

function isWorkspaceLink(src: string): boolean {
  return src.toLowerCase().startsWith(WORKSPACE_LINK_PREFIX);
}

/**
 * A Markdown file as the preview draws it (react-markdown with GFM, inside the
 * `prose` block), as markup for the print view. The frontmatter, which the
 * preview folds into a panel, is left out. A link to another workspace file is
 * kept as its text, since it leads nowhere on paper; a web link stays a link,
 * which a PDF keeps clickable. A relative or `workspace://` picture gets the
 * same signed link the preview loads it from, resolved before the markup is
 * handed over; one that cannot be resolved prints as its alt text.
 */
export async function renderMarkdownForPrint(markdown: string, assets: PrintAssets): Promise<string> {
  const { body } = splitFrontmatter(markdown);
  const components: Components = {
    a: ({ href, children }) => {
      const link = typeof href === "string" ? classifyMarkdownLink(assets.baseDir, href) : null;
      if (!href || link?.kind === "workspace") return <span>{children}</span>;
      return <a href={href}>{children}</a>;
    },
    img: ({ src, alt, title }) => {
      const raw = typeof src === "string" ? src : "";
      if (isWorkspaceLink(raw)) {
        const target = parseWorkspaceHref(raw);
        if (!target.workspaceId || !target.path) return <span>{alt ?? ""}</span>;
        return (
          <img data-print-workspace={target.workspaceId} data-print-asset={target.path} alt={alt ?? ""} title={title} />
        );
      }
      const link = classifyMarkdownLink(assets.baseDir, raw);
      if (link?.kind === "workspace") return <img data-print-asset={link.path} alt={alt ?? ""} title={title} />;
      return <img src={raw} alt={alt ?? ""} title={title} />;
    },
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    flushSync(() => {
      root.render(
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={components}
          // A picture's workspace:// link is read by the img handler above and never reaches the page as it is.
          urlTransform={(url, key, node) =>
            key === "src" && node.tagName === "img" && isWorkspaceLink(url) ? url : defaultUrlTransform(url)
          }
        >
          {body}
        </ReactMarkdown>,
      );
    });
  } finally {
    // The markup is all that is kept; the pictures resolve on a copy, with no React tree left behind.
    const rendered = container.innerHTML;
    root.unmount();
    container.innerHTML = rendered;
  }
  markLongBlocks(container);
  await Promise.all(
    Array.from(container.querySelectorAll<HTMLImageElement>("img[data-print-asset]")).map(async (img) => {
      const path = img.getAttribute("data-print-asset") ?? "";
      const workspaceId = img.getAttribute("data-print-workspace");
      img.removeAttribute("data-print-asset");
      img.removeAttribute("data-print-workspace");
      try {
        if (workspaceId === null) {
          img.setAttribute("src", await assets.resolveAssetUrl(path));
        } else if (assets.resolveWorkspaceFileUrl) {
          img.setAttribute("src", await assets.resolveWorkspaceFileUrl(workspaceId, path));
        } else {
          throw new Error("No signer for a picture in another workspace");
        }
      } catch {
        img.replaceWith(document.createTextNode(img.alt));
      }
    }),
  );
  return `<article class="prose prose-base max-w-none">${container.innerHTML}</article>`;
}
