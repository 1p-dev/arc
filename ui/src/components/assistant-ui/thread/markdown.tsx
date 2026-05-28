// Markdown rendering: link/media transforms, code blocks, inline images and
// workspace media, plus the memoised MarkdownText component.

import { Children, isValidElement, memo, useEffect, useMemo, useState, type ComponentPropsWithoutRef, type HTMLAttributes, type ReactNode } from "react";
import type { Element as HastElement } from "hast";
import { Check, Copy, FileText, Folder, ImageOff, PanelRightOpen } from "lucide-react";
import { Link } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import mime from "mime";
import { useGateway } from "@/gateway/hooks";
import FileViewer from "@/components/workspace/FileViewer";

const mediaSanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "video",
    "audio",
    "source",
    "iframe",
    "figure",
    "figcaption",
  ],
  attributes: {
    ...defaultSchema.attributes,
    video: ["controls", "src", "width", "height", "style", "preload", "poster", "playsinline", "muted", "loop", "autoplay"],
    audio: ["controls", "src", "preload", "loop", "muted"],
    source: ["src", "type"],
    iframe: ["src", "width", "height", "style", "sandbox", "allow", "loading", "title"],
  },
  protocols: {
    ...defaultSchema.protocols,
    // Allow workspace:// and artifact:// alongside defaults for links and media
    href: [...(defaultSchema.protocols?.href ?? []), "workspace", "artifact"],
    src: ["http", "https", "workspace"],
  },
};

/** Click-to-copy inline `<code>` with a hover tooltip. */
const InlineCode = ({ children }: { children: ReactNode }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().length > 0) return;
    navigator.clipboard.writeText(textFromNode(children));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <span className="relative group/inline-code inline-block">
      <code
        role="button"
        tabIndex={0}
        aria-label="Copy code to clipboard"
        onClick={handleCopy}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleCopy();
          }
        }}
        className="cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring text-[hsl(var(--brand-icon))] bg-[hsl(var(--brand-icon)/0.08)] border border-[hsl(var(--brand-icon)/0.18)] rounded px-1 py-0.5 font-mono text-[0.92em]"
      >
        {children}
      </code>
      <span
        role="tooltip"
        className="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 z-10 whitespace-nowrap rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm opacity-0 group-hover/inline-code:opacity-100 group-focus-within/inline-code:opacity-100 transition-opacity"
      >
        {copied ? "Copied!" : "Click to copy"}
      </span>
    </span>
  );
};

/** Click-to-copy code block with a hover tooltip. */
const CodeBlock = ({ children, className, ...rest }: HTMLAttributes<HTMLPreElement>) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    // Respect an active text selection inside the block so users can still
    // copy a sub-string by dragging without triggering a full-block copy.
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().length > 0) return;
    navigator.clipboard.writeText(textFromNode(children));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const tooltip = copied ? "Copied!" : "Click to copy";

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label="Copy code to clipboard"
      onClick={handleCopy}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleCopy();
        }
      }}
      className="relative group/code cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xl"
    >
      <pre className={`${className ?? ""} max-w-full overflow-x-auto text-[hsl(var(--brand-icon))]`} {...rest}>{children}</pre>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-2 right-2 p-1.5 rounded-xl bg-background/80 border border-border text-muted-foreground opacity-0 group-hover/code:opacity-100 group-focus-visible/code:opacity-100 transition-opacity"
      >
        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </span>
      <span
        role="tooltip"
        className="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm opacity-0 group-hover/code:opacity-100 group-focus-visible/code:opacity-100 transition-opacity"
      >
        {tooltip}
      </span>
    </div>
  );
};

const ARTIFACT_LINK_PREFIX = "artifact://";
const WORKSPACE_LINK_PREFIX = "workspace://";
const PREVIEW_URL_LINK_PREFIX = "preview-url://";
const SAFE_URL_PREFIXES = ["http://", "https://", "mailto:", "tel:", ARTIFACT_LINK_PREFIX, WORKSPACE_LINK_PREFIX, PREVIEW_URL_LINK_PREFIX];

function textFromNode(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") {
        return String(child);
      }
      if (isValidElement<{ children?: ReactNode }>(child)) {
        return textFromNode(child.props.children);
      }
      return "";
    })
    .join("");
}

function transformMarkdownUrl(url: string): string {
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();

  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return trimmed;
  if (SAFE_URL_PREFIXES.some((prefix) => lower.startsWith(prefix))) return trimmed;

  return "";
}

function parseArtifactHref(href: string): {
  id: string;
  title?: string;
  description?: string;
} {
  const raw = href.slice(ARTIFACT_LINK_PREFIX.length);
  const [encodedId, query = ""] = raw.split("?");
  const safeDecode = (value: string) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const id = safeDecode(encodedId || "");
  const params = new URLSearchParams(query);
  const titleRaw = params.get("title");
  const descriptionRaw = params.get("description");
  const title = titleRaw ? safeDecode(titleRaw) : undefined;
  const description = descriptionRaw ? safeDecode(descriptionRaw) : undefined;
  return { id, title, description };
}

export interface WorkspaceOpenTarget {
  workspaceId: string;
  path?: string;
  preview?: "standard" | "wide";
}

/**
 * Target for a `preview-url://...` markdown link: an external URL the operator
 * can click in chat to open in the wide (or standard) preview pane. Used by
 * the host_site / interactive-page family — the agent emits a button-link, the
 * UI calls openUrlPreview when clicked. Solves the "I want a button that opens
 * in the preview, not a new tab" gap that workspace:// covers for local files
 * but plain URLs do not.
 */
export interface PreviewUrlOpenTarget {
  url: string;
  mode?: "standard" | "wide";
  /** Optional workspace backing this URL (for host_site mounts). When set,
   *  the preview pane auto-reloads the iframe whenever files in that
   *  workspace change. */
  workspaceId?: string;
}

function parsePreviewUrlHref(href: string): PreviewUrlOpenTarget | null {
  const raw = href.slice(PREVIEW_URL_LINK_PREFIX.length);
  if (!raw) return null;
  // preview-url://<encoded-url>[?mode=wide|standard][&workspaceId=...]
  // The query string is appended AFTER the encoded URL; split on the LAST '?'
  // so any '?' inside the encoded URL is preserved. We only treat the trailing
  // segment as a query when its first token is one of our known params --
  // otherwise it's a '?' inside the URL itself and should stay encoded.
  const lastQ = raw.lastIndexOf("?");
  let urlPart = raw;
  let queryPart = "";
  if (lastQ !== -1 && /^(mode=(wide|standard)|workspaceId=)\b/.test(raw.slice(lastQ + 1))) {
    urlPart = raw.slice(0, lastQ);
    queryPart = raw.slice(lastQ + 1);
  }
  let url: string;
  try {
    url = decodeURIComponent(urlPart);
  } catch {
    url = urlPart;
  }
  if (!url.startsWith("http://") && !url.startsWith("https://") && !url.startsWith("/")) return null;
  const params = new URLSearchParams(queryPart);
  const modeRaw = params.get("mode");
  const mode = modeRaw === "wide" || modeRaw === "standard" ? modeRaw : undefined;
  const workspaceIdRaw = params.get("workspaceId");
  const workspaceId = workspaceIdRaw ? workspaceIdRaw : undefined;
  return { url, mode, workspaceId };
}

function parseWorkspaceHref(href: string): WorkspaceOpenTarget {
  const raw = href.slice(WORKSPACE_LINK_PREFIX.length);
  const [pathPart, queryPart = ""] = raw.split("?");
  const params = new URLSearchParams(queryPart);
  const previewRaw = params.get("preview");
  const preview = previewRaw === "wide" || previewRaw === "standard" ? previewRaw : undefined;

  const slashIdx = pathPart.indexOf("/");
  if (slashIdx === -1) {
    return { workspaceId: decodeURIComponent(pathPart), preview };
  }
  return {
    workspaceId: decodeURIComponent(pathPart.slice(0, slashIdx)),
    path: decodeURIComponent(pathPart.slice(slashIdx + 1)),
    preview,
  };
}

/** Resolves a workspace:// URL to a signed HTTP URL and renders via FileViewer. */
function InlineWorkspaceMedia({ src, mediaType }: { src: string; mediaType: "video" | "audio" }) {
  const gateway = useGateway();
  const [signedUrl, setSignedUrl] = useState<string | undefined>();

  const parsed = useMemo(() => {
    if (!src.startsWith(WORKSPACE_LINK_PREFIX)) return null;
    return parseWorkspaceHref(src);
  }, [src]);

  const fileName = parsed?.path?.split("/").pop() ?? "";
  const mimeType = useMemo(() => mime.getType(fileName) ?? (mediaType === "video" ? "video/webm" : "audio/mpeg"), [fileName, mediaType]);

  useEffect(() => {
    if (!parsed?.workspaceId || !parsed?.path) return;
    const base = gateway.httpBaseUrl;
    if (!base || !gateway.token) return;

    const u = new URL("/__jobs__/workspace-file", base);
    u.searchParams.set("workspaceId", parsed.workspaceId);
    u.searchParams.set("path", parsed.path);

    let cancelled = false;
    gateway.signedUrl(u.toString()).then((signed) => {
      if (!cancelled) setSignedUrl(signed);
    });
    return () => { cancelled = true; };
  }, [parsed, gateway]);

  if (!parsed) {
    // Not a workspace URL -- resolve relative gateway paths (/__files__/, /__jobs__/) against the gateway origin
    let resolvedSrc = src;
    if (src.startsWith("/") && gateway.httpBaseUrl) {
      resolvedSrc = new URL(src, gateway.httpBaseUrl).toString();
    }
    const inferredMime = mime.getType(resolvedSrc.split("?")[0]) ?? (mediaType === "video" ? "video/mp4" : "audio/mpeg");
    const inferredName = resolvedSrc.split("/").pop()?.split("?")[0] ?? "";
    return (
      <div className="not-prose my-2 rounded-lg border border-border overflow-hidden">
        <FileViewer content="" mimeType={inferredMime} directUrl={resolvedSrc} fileName={inferredName} />
      </div>
    );
  }

  if (!signedUrl) {
    return (
      <div className="not-prose my-2 flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading {mediaType}...
      </div>
    );
  }

  return (
    <div className="my-2 [&_.plyr]:shadow-none">
      <FileViewer content="" mimeType={mimeType} directUrl={signedUrl} fileName={fileName} />
    </div>
  );
}

/** Resolves relative gateway paths (`/__files__/`, `/__jobs__/`) against the
 *  gateway origin so markdown images work outside same-origin deployments
 *  (e.g. local Vite at :3248 talking to a gateway on another port). Renders an
 *  inline expiry/error notice on load failure — serve-file URLs are
 *  short-lived, so a broken image otherwise becomes a permanent dead pixel in
 *  chat history. */
function InlineImage({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  const gateway = useGateway();
  const [errored, setErrored] = useState(false);

  const resolvedSrc = useMemo(() => {
    if (!src) return "";
    if (src.startsWith("/") && gateway.httpBaseUrl) {
      try {
        return new URL(src, gateway.httpBaseUrl).toString();
      } catch {
        return src;
      }
    }
    return src;
  }, [src, gateway.httpBaseUrl]);

  if (!resolvedSrc) return null;

  if (errored) {
    const isQr = (alt ?? "").toLowerCase().includes("qr") || (src ?? "").toLowerCase().includes("qr");
    return (
      <span className="not-prose my-2 inline-flex items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-1.5 text-sm text-muted-foreground">
        <ImageOff className="h-4 w-4 shrink-0" />
        <span>
          {isQr
            ? "QR code expired or failed to load — ask the agent to generate a fresh one."
            : "Image failed to load."}
        </span>
      </span>
    );
  }

  return <img src={resolvedSrc} alt={alt} title={title} onError={() => setErrored(true)} />;
}

interface MarkdownTextProps {
  text: string;
  onArtifactOpen?: (artifactId: string) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onPreviewUrlOpen?: (target: PreviewUrlOpenTarget) => void;
}

/** HTML tags that ReactMarkdown swaps into a custom React component (audio
 *  player, video player, sandboxed iframe). While the tag is mid-stream the
 *  raw markup briefly shows as text before rehype-raw recognises the complete
 *  element — the visible "flash of HTML" during a streaming response. Other
 *  tags (`<a>`, `<code>`, etc) render acceptably as plain text in the
 *  meantime so we leave them alone. Frank's c71d91d1 generalised this from
 *  the earlier audio-only `hideIncompleteAudioTags`.
 */
const STREAMING_HIDE_TAGS = ["audio", "video", "iframe"] as const;

/** Strip any tag from `STREAMING_HIDE_TAGS` whose matching close hasn't
 *  arrived yet. Complete pairs are passed through untouched. */
function hideIncompleteHtml(text: string): string {
  let result = text;
  for (const tag of STREAMING_HIDE_TAGS) {
    if (result.indexOf(`<${tag}`) === -1) continue;
    let out = "";
    let pos = 0;
    const openNeedle = `<${tag}`;
    const closeNeedle = `</${tag}>`;
    while (pos < result.length) {
      const open = result.indexOf(openNeedle, pos);
      if (open === -1) {
        out += result.slice(pos);
        break;
      }
      // Tag-name boundary check: `<videofoo` shouldn't match `<video`.
      const afterName = result.charCodeAt(open + openNeedle.length);
      const isBoundary = afterName === 32 || afterName === 9 || afterName === 10
        || afterName === 13 || afterName === 47 || afterName === 62; // space, tab, \n, \r, /, >
      if (!isBoundary) {
        out += result.slice(pos, open + openNeedle.length);
        pos = open + openNeedle.length;
        continue;
      }
      out += result.slice(pos, open);
      const close = result.indexOf(closeNeedle, open);
      if (close === -1) break; // tail is mid-stream; hide from here on
      const endOfClose = close + closeNeedle.length;
      out += result.slice(open, endOfClose);
      pos = endOfClose;
    }
    result = out;
  }
  return result;
}

/** Renders text content as markdown and supports artifact and workspace link cards.
 *
 *  Memoised on `text` only (see exported `MarkdownText` below). Callback props
 *  are not part of the equality check on purpose — their behaviour is stable
 *  and including them would defeat memo, since most parents create fresh
 *  function references each render. The text content is the only thing
 *  that drives ReactMarkdown's expensive re-parse on each streaming chunk —
 *  Frank's perf fix from ce47a703.
 */
const MarkdownTextInner = ({ text, onArtifactOpen, onWorkspaceOpen, onPreviewUrlOpen }: MarkdownTextProps) => {
  const cleanText = hideIncompleteHtml(text);
  return (
  <div className="prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground prose-h1:text-xl prose-h2:text-lg prose-h3:text-base prose-ul:my-1 prose-ol:my-1 prose-li:my-0 prose-li:text-foreground prose-strong:text-foreground prose-pre:my-2 prose-pre:bg-muted prose-pre:text-foreground prose-code:text-sm prose-code:bg-muted prose-code:rounded prose-code:px-1.5 prose-code:py-0.5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed">
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkBreaks]}
      rehypePlugins={[rehypeRaw, [rehypeSanitize, mediaSanitizeSchema]]}
      urlTransform={transformMarkdownUrl}
      components={{
        pre: CodeBlock,
        code: ({ className, children, node: _node, ...props }: ComponentPropsWithoutRef<"code"> & { node?: unknown }) => {
          // Block code (inside <pre>) is handled by CodeBlock — pass through.
          // Detect block via `language-` className or multi-line content.
          const text = typeof children === "string" ? children : "";
          const isBlock = (className && className.startsWith("language-")) || text.includes("\n");
          if (isBlock) {
            return <code className={className} {...props}>{children}</code>;
          }
          return <InlineCode>{children}</InlineCode>;
        },
        a: ({ href, children, node: _node, ...props }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) => {
          if (href?.startsWith(ARTIFACT_LINK_PREFIX)) {
            const parsed = parseArtifactHref(href);
            const artifactId = parsed.id;
            const rawLabel = textFromNode(children);
            const labelTitle = rawLabel.replace(/^artifact:\s*/i, "") || "Artifact";
            const title = parsed.title || labelTitle;
            const description = parsed.description || "Open in canvas";
            return (
              <button
                type="button"
                onClick={() => onArtifactOpen?.(artifactId)}
                className="not-prose my-2 block w-full rounded-lg border border-border bg-muted/50 px-3 py-2 no-underline transition-colors hover:bg-accent text-left cursor-pointer"
              >
                <span className="flex items-start gap-2">
                  <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="flex-1 min-w-0">
                    <span className="block truncate text-sm font-medium text-foreground">{title}</span>
                    <span className="block text-xs text-muted-foreground">{description}</span>
                  </span>
                  <span className="pt-0.5 text-[11px] uppercase tracking-wide text-muted-foreground">Open</span>
                </span>
              </button>
            );
          }

          if (href?.startsWith(WORKSPACE_LINK_PREFIX)) {
            const parsed = parseWorkspaceHref(href);
            const rawLabel = textFromNode(children);
            const title = rawLabel || parsed.path || "Workspace";
            return (
              <button
                type="button"
                onClick={() => onWorkspaceOpen?.(parsed)}
                className="not-prose my-1 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-2 py-1 no-underline transition-colors hover:bg-accent text-sm cursor-pointer"
              >
                <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate text-foreground">{title}</span>
              </button>
            );
          }

          if (href?.startsWith(PREVIEW_URL_LINK_PREFIX)) {
            const parsed = parsePreviewUrlHref(href);
            if (parsed) {
              const rawLabel = textFromNode(children);
              const title = rawLabel || "Open preview";
              return (
                <button
                  type="button"
                  onClick={() => onPreviewUrlOpen?.(parsed)}
                  className="not-prose my-1 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-2 py-1 no-underline transition-colors hover:bg-accent text-sm cursor-pointer"
                  title={`Open ${parsed.url} in the ${parsed.mode === "standard" ? "standard" : "wide"} preview pane`}
                >
                  <PanelRightOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate text-foreground">{title}</span>
                </button>
              );
            }
          }

          if (!href) {
            return <span className="text-foreground">{children}</span>;
          }

          // Relative SPA path (e.g. `/jobs/<id>`, `/manage/memories`). The
          // webchat lives inside the Easy UI, so internal links must stay
          // in-app — never `target="_blank"` and never a full page reload.
          // `//foo` is a protocol-relative external URL; explicitly excluded.
          if (href.startsWith("/") && !href.startsWith("//")) {
            return (
              <Link {...props} to={href} className="text-[hsl(var(--brand-icon))] underline underline-offset-2 hover:opacity-80">
                {children}
              </Link>
            );
          }

          return (
            <a {...props} href={href} target="_blank" rel="noreferrer" className="text-[hsl(var(--brand-icon))] underline underline-offset-2 hover:opacity-80">
              {children}
            </a>
          );
        },
        video: ({ node, src, children, ...props }: ComponentPropsWithoutRef<"video"> & { node?: HastElement; children?: React.ReactNode }) => {
          // src can be on the <video> tag or on a <source> child
          let mediaSrc = src ?? "";
          if (!mediaSrc && node?.children) {
            for (const child of node.children) {
              if (child.type === "element" && child.tagName === "source" && typeof child.properties?.src === "string") {
                mediaSrc = child.properties.src;
                break;
              }
            }
          }
          return <InlineWorkspaceMedia src={mediaSrc} mediaType="video" />;
        },
        audio: ({ node, src, children, ...props }: ComponentPropsWithoutRef<"audio"> & { node?: HastElement; children?: React.ReactNode }) => {
          let mediaSrc = src ?? "";
          if (!mediaSrc && node?.children) {
            for (const child of node.children) {
              if (child.type === "element" && child.tagName === "source" && typeof child.properties?.src === "string") {
                mediaSrc = child.properties.src;
                break;
              }
            }
          }
          return <InlineWorkspaceMedia src={mediaSrc} mediaType="audio" />;
        },
        img: ({ node: _node, src, alt, title }: ComponentPropsWithoutRef<"img"> & { node?: unknown }) => (
          <InlineImage
            src={typeof src === "string" ? src : undefined}
            alt={typeof alt === "string" ? alt : undefined}
            title={typeof title === "string" ? title : undefined}
          />
        ),
        iframe: ({ node: _node, style, ...props }: ComponentPropsWithoutRef<"iframe"> & { node?: unknown }) => (
          <iframe
            {...props}
            sandbox="allow-scripts allow-same-origin"
            loading="lazy"
            className="not-prose my-2 w-full rounded-lg border border-border"
            // Apply the embed's own style first, then force our containment
            // last so a pasted embed can't break out of its bubble and overlay
            // the chat (e.g. style="position:fixed" or a width wider than the
            // message column). #41
            style={{
              minHeight: 400,
              ...((style as React.CSSProperties) || {}),
              position: "relative",
              width: "100%",
              maxWidth: "100%",
            }}
          />
        ),
      }}
    >
      {cleanText}
    </ReactMarkdown>
  </div>
  );
};

export const MarkdownText = memo(MarkdownTextInner, (prev, next) => prev.text === next.text);
