import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import { isLoadablePictureUrl } from "@/lib/markdown-image-url";
import { isWorkspaceLink } from "@/lib/workspace-link";

/**
 * What a file's Markdown may carry into the page, for the file tab and the print view alike. react-markdown strips
 * every address but a few schemes; a picture's source also keeps a `workspace://` link (the picture resolver signs it,
 * `useMarkdownImageUrl`) and an inline `data:image/` one, as the editor shows them. Links and every other attribute
 * keep the default, so `javascript:`, `vbscript:`, `data:text/html` and a `workspace://` href reach no element.
 */
export const fileMarkdownUrlTransform: UrlTransform = (url, key, node) => {
  if (key === "src" && node.tagName === "img" && (isWorkspaceLink(url) || isLoadablePictureUrl(url))) return url;
  return defaultUrlTransform(url);
};
