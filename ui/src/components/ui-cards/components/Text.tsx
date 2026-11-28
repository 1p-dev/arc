/**
 * Text: Markdown with HTML off, in one of the catalogue's variants. Headings
 * are capped so a card never shouts in a chat; a link inside the text obeys
 * the Link component's allow-list after react-markdown's own (so `https:` and
 * `mailto:` open, and a `tel:` in text stays words: a call is a Link), and an
 * image inside the text is dropped (media goes through Image).
 *
 * The renderer is react-markdown with GFM and hard breaks, the same library
 * and plugins the chat's `MarkdownText` is built on. `MarkdownText` itself is
 * not used: it needs the gateway and the router (seam S8 forbids both inside
 * a card) and it opens any href.
 */
import { Fragment, memo, useContext, type ComponentPropsWithoutRef, type CSSProperties, type JSX, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { isAllowedLinkHref, isWorkspaceHref, workspaceHrefRoute, workspaceIdOfHref, WorkspaceLinkContext } from "./link-policy";
import { toneOf, weightStyle, type ComponentProps, type Tone } from "./types";

export type TextVariant = "h1" | "h2" | "h3" | "h4" | "h5" | "caption" | "body" | "overline";

export interface TextProps {
  text: string;
  variant?: TextVariant;
  tone?: Tone;
  maxLines?: number;
}

const VARIANTS: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "caption", "body", "overline"]);
const HEADING_TAG: Record<string, keyof JSX.IntrinsicElements> = { h1: "h1", h2: "h2", h3: "h3", h4: "h4", h5: "h5" };

function cardUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (isWorkspaceHref(trimmed)) return trimmed;
  return defaultUrlTransform(url);
}

function SafeAnchor({ href, children, ...rest }: ComponentPropsWithoutRef<"a">) {
  const wsHost = useContext(WorkspaceLinkContext);
  if (!isAllowedLinkHref(href) || typeof href !== "string") return <span>{children}</span>;
  const address = href.trim();
  if (isWorkspaceHref(address)) {
    const wsId = workspaceIdOfHref(address);
    const route = workspaceHrefRoute(address);
    if (!wsId || !route || (wsHost.canOpen && !wsHost.canOpen(wsId))) return <span>{children}</span>;
    const onClick = wsHost.open
      ? (event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault();
          wsHost.open?.(address);
        }
      : undefined;
    return (
      <a {...rest} href={route} target="_blank" rel="noopener noreferrer" onClick={onClick}>
        {children}
      </a>
    );
  }
  return (
    <a {...rest} href={address} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

const Unwrap = ({ children }: { children?: ReactNode }) => <Fragment>{children}</Fragment>;

/** Block Markdown: a heading written in the text is capped at the h2 size, and raw images are dropped. */
const BLOCK_COMPONENTS: Components = {
  a: SafeAnchor,
  img: () => null,
  h1: ({ children }) => (
    <h2 className="uc-text" data-variant="h2">
      {children}
    </h2>
  ),
  h2: ({ children }) => (
    <h3 className="uc-text" data-variant="h3">
      {children}
    </h3>
  ),
  h3: ({ children }) => (
    <h4 className="uc-text" data-variant="h4">
      {children}
    </h4>
  ),
  h4: ({ children }) => (
    <h5 className="uc-text" data-variant="h5">
      {children}
    </h5>
  ),
  h5: ({ children }) => (
    <h5 className="uc-text" data-variant="h5">
      {children}
    </h5>
  ),
  h6: ({ children }) => (
    <h5 className="uc-text" data-variant="h5">
      {children}
    </h5>
  ),
};

/** Inline Markdown for headings, captions and overlines: paragraphs unwrapped, nothing block-level. */
const INLINE_COMPONENTS: Components = { a: SafeAnchor, img: () => null, p: Unwrap };
const INLINE_ELEMENTS = ["p", "strong", "em", "code", "a", "del", "br"];

const PLUGINS = [remarkGfm, remarkBreaks];

/**
 * Inline text is one run of words, so block syntax is read as the words it is: a heading "1. Which canals" keeps its
 * number rather than becoming a list whose marker is dropped (live check 2026-10-12, fault 10), and "- ", "# ", "> ",
 * a rule, a fence or an indent stay as written. micromark's own switch for its constructs.
 */
function remarkInline(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  (data.micromarkExtensions ??= []).push({ disable: { null: ["list", "headingAtx", "setextUnderline", "thematicBreak", "blockQuote", "codeIndented", "codeFenced", "definition"] } });
}
const INLINE_PLUGINS = [...PLUGINS, remarkInline];

/**
 * A line of helper text (a form's description, a field's) in the same inline
 * Markdown a caption takes: links through the allow-list, bold, inline code,
 * single newlines as line breaks, HTML off, nothing block-level.
 */
export function InlineMarkdown({ source }: { source: string }) {
  return (
    <ReactMarkdown remarkPlugins={INLINE_PLUGINS} components={INLINE_COMPONENTS} allowedElements={INLINE_ELEMENTS} urlTransform={cardUrlTransform} unwrapDisallowed>
      {source}
    </ReactMarkdown>
  );
}

/**
 * A figure: a word or two, or a short amount (a price, a distance, a time). A row card keeps a figure at its end on one
 * line at its own width (components.css); a sentence there is not a figure and wraps inside the card (live check
 * 2026-10-12, fault 4: a step's words after its number ran 100 px past the card at 390).
 */
const isFigure = (s: string) => !s.includes("\n") && (s.length <= 12 || (s.length <= 24 && /[\d$€£¥%]/.test(s)));

function Text({ text, variant, tone, maxLines, accessibility, weight, density: _density }: ComponentProps<TextProps>) {
  const source = typeof text === "string" ? text : text == null ? "" : String(text);
  // A part an item does not have (a row bound to a description only some rows carry) is not drawn at all. A part it
  // has but left blank, in a weighted slot, keeps the slot empty: a table row's blank cell holds its column, so the
  // cells after it stay under their own product (mai, 2026-11-09: a blank spec slid the next value one column left).
  if (source.trim() === "") {
    const slot = typeof text === "string" ? weightStyle(weight) : undefined;
    return slot ? <div className="uc-text" data-view="Text" data-blank="" style={slot} aria-hidden="true" /> : null;
  }
  const kind: TextVariant = typeof variant === "string" && VARIANTS.has(variant) ? (variant as TextVariant) : "body";
  const lines = typeof maxLines === "number" && Number.isFinite(maxLines) && maxLines >= 1 ? Math.floor(maxLines) : undefined;
  const style = {
    ...weightStyle(weight),
    ...(lines ? { "--uc-lines": String(lines) } : {}),
  } as CSSProperties;
  const shared = {
    className: "uc-text",
    "data-view": "Text",
    "data-variant": kind,
    "data-tone": toneOf(tone),
    "data-clamp": lines ? "true" : undefined,
    "data-figure": isFigure(source.trim()) ? "" : undefined,
    style,
    "aria-label": accessibility?.label,
  };
  const Heading = HEADING_TAG[kind];
  if (Heading) {
    return (
      <Heading {...shared}>
        <ReactMarkdown remarkPlugins={INLINE_PLUGINS} components={INLINE_COMPONENTS} allowedElements={INLINE_ELEMENTS} urlTransform={cardUrlTransform} unwrapDisallowed>
          {source}
        </ReactMarkdown>
      </Heading>
    );
  }
  if (kind === "caption" || kind === "overline") {
    return (
      <p {...shared}>
        <ReactMarkdown remarkPlugins={INLINE_PLUGINS} components={INLINE_COMPONENTS} allowedElements={INLINE_ELEMENTS} urlTransform={cardUrlTransform} unwrapDisallowed>
          {source}
        </ReactMarkdown>
      </p>
    );
  }
  return (
    <div {...shared} className="uc-text uc-md">
      <ReactMarkdown remarkPlugins={PLUGINS} components={BLOCK_COMPONENTS} urlTransform={cardUrlTransform}>
        {source}
      </ReactMarkdown>
    </div>
  );
}

export default memo(Text);
