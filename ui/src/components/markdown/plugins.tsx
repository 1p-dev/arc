/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useEffect, useState } from "react";
import { PlateElement, ParagraphPlugin, createPlatePlugin, type PlateElementProps } from "platejs/react";
import { TrailingBlockPlugin } from "platejs";
import {
  BoldPlugin,
  ItalicPlugin,
  StrikethroughPlugin,
  CodePlugin,
  H1Plugin,
  H2Plugin,
  H3Plugin,
  BlockquotePlugin,
  HorizontalRulePlugin,
} from "@platejs/basic-nodes/react";
import { CodeBlockPlugin, CodeLinePlugin, CodeSyntaxPlugin } from "@platejs/code-block/react";
import { LinkPlugin } from "@platejs/link/react";
import { ListPlugin } from "@platejs/list/react";
import { MarkdownPlugin } from "@platejs/markdown";
import { TableCellHeaderPlugin, TableCellPlugin, TablePlugin, TableRowPlugin } from "@platejs/table/react";
import remarkGfm from "remark-gfm";
import { classifyMarkdownLink } from "@/components/workspace/resolveMarkdownLink";
import { RAW_BLOCK, RAW_INLINE, RULES, STRINGIFY, remarkKeepRaw } from "./round-trip";

/**
 * The rich Markdown editor's elements and plugins. Underline is left out: Markdown has none, and Plate writes it as an
 * MDX tag the writer cannot write, so one underline stopped every later save (#83). What the editor has no element for
 * comes in as a raw piece (round-trip.ts), shown as written and saved back byte for byte.
 */

const HrPlugin = HorizontalRulePlugin.configure({
  render: { node: () => <hr className="my-4 border-border" /> },
});

// Tables, as GitHub-flavoured Markdown writes them. Without them a table came in as lines of pipes in a paragraph
// and a save from the rich view could flatten it (operator, 2026-10-13: "the main view doesn't seem to show
// tables"). Read-only cells are styled as the chat's tables are; editing is typing in a cell.
function TableElement({ children, ...props }: PlateElementProps) {
  return (
    <PlateElement {...props} className="my-4 overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <tbody>{children}</tbody>
      </table>
    </PlateElement>
  );
}

function TableRowElement(props: PlateElementProps) {
  return <PlateElement {...props} as="tr" />;
}

function TableCellElement(props: PlateElementProps) {
  return <PlateElement {...props} as="td" className="border border-border px-3 py-1.5 align-top" />;
}

function TableHeaderCellElement(props: PlateElementProps) {
  return <PlateElement {...props} as="th" className="border border-border bg-muted px-3 py-1.5 text-left font-semibold" />;
}

// A link in the text, inline. Plate gives it an address only for a safe scheme, so one spelled `javascript:` has
// nothing to follow. A click puts the caret in it; Ctrl or Cmd + click opens it in a new tab.
function LinkElement(props: PlateElementProps) {
  return <PlateElement {...props} as="a" />;
}

/**
 * Where a Markdown file being edited sits, so its relative pictures (`img/chart.png`) draw from the workspace, as
 * they do in the file's read view: the folder, and the signed link for a workspace path (FilePreviewPane's).
 */
export type MarkdownAssets = { baseDir: string; resolveAssetUrl: (path: string) => Promise<string> };
export const MarkdownAssetsContext = createContext<MarkdownAssets | null>(null);

// An image, which had no element of its own: it showed as nothing, and a save wrote its alt text in again as a
// title. A picture on the web shows; a workspace path shows from the workspace when the editor knows the file's
// folder (MarkdownAssetsContext), and otherwise as a chip naming it. Void, so the cursor steps over it.
function ImageElement({ children, ...props }: PlateElementProps) {
  const url = typeof props.element.url === "string" ? props.element.url : "";
  const caption = Array.isArray(props.element.caption) ? (props.element.caption as { text?: string }[]) : [];
  const alt = caption.map((part) => part.text ?? "").join("");
  const assets = useContext(MarkdownAssetsContext);
  const link = assets && url ? classifyMarkdownLink(assets.baseDir, url) : null;
  const workspacePath = link?.kind === "workspace" ? link.path : null;
  const [resolved, setResolved] = useState<{ path: string; src: string } | null>(null);
  useEffect(() => {
    if (!workspacePath || !assets) return;
    let cancelled = false;
    assets
      .resolveAssetUrl(workspacePath)
      .then((src) => {
        if (!cancelled) setResolved({ path: workspacePath, src });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [workspacePath, assets]);
  const src = /^(https?:|data:image\/)/i.test(url) ? url : resolved?.path === workspacePath ? resolved?.src : undefined;
  return (
    <PlateElement {...props} className="my-3">
      <div contentEditable={false} className="select-none">
        {src ? (
          <img src={src} alt={alt} className="max-w-full rounded-md" />
        ) : (
          <span className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-border bg-muted px-2 py-1 text-xs text-muted-foreground">
            Image: {alt || url}
          </span>
        )}
      </div>
      {children}
    </PlateElement>
  );
}

const ImagePlugin = createPlatePlugin({
  key: "img",
  node: { isElement: true, isVoid: true, component: ImageElement },
});

/** What the editor holds as written and cannot change in place: shown as its Markdown. */
const RAW_HINT = "Shown as written. Change it in the Markdown view.";

function RawBlockElement({ children, ...props }: PlateElementProps) {
  const source = String(props.element.source ?? "");
  return (
    <PlateElement {...props} className="my-3">
      <div contentEditable={false} title={RAW_HINT} className="not-prose select-none whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 font-mono text-xs text-muted-foreground">
        {source}
      </div>
      {children}
    </PlateElement>
  );
}

function RawInlineElement({ children, ...props }: PlateElementProps) {
  const source = String(props.element.source ?? "");
  return (
    <PlateElement {...props} as="span">
      <span contentEditable={false} title={RAW_HINT} className="not-prose select-none rounded bg-muted px-1 font-mono text-[0.85em] text-muted-foreground">
        {source}
      </span>
      {children}
    </PlateElement>
  );
}

const RawBlockPlugin = createPlatePlugin({ key: RAW_BLOCK, node: { isElement: true, isVoid: true, component: RawBlockElement } });
const RawInlinePlugin = createPlatePlugin({ key: RAW_INLINE, node: { isElement: true, isInline: true, isVoid: true, component: RawInlineElement } });

export const MARKDOWN_EDITOR_PLUGINS = [
  ParagraphPlugin,
  H1Plugin,
  H2Plugin,
  H3Plugin,
  BlockquotePlugin,
  HrPlugin,
  ListPlugin,
  CodeBlockPlugin,
  CodeLinePlugin,
  CodeSyntaxPlugin,
  BoldPlugin,
  ItalicPlugin,
  StrikethroughPlugin,
  CodePlugin,
  LinkPlugin.configure({ options: { defaultLinkAttributes: { target: "_blank", rel: "noreferrer noopener" } } }).withComponent(LinkElement),
  TablePlugin.withComponent(TableElement),
  TableRowPlugin.withComponent(TableRowElement),
  TableCellPlugin.withComponent(TableCellElement),
  TableCellHeaderPlugin.withComponent(TableHeaderCellElement),
  ImagePlugin,
  RawBlockPlugin,
  RawInlinePlugin,
  // Room for the caret after a table, a code block or a raw piece at the end of a text. Being empty, it is never written.
  TrailingBlockPlugin,
  // GitHub-flavoured Markdown: tables, task lists, strikethrough and autolinks, as the chat and the read view parse it.
  MarkdownPlugin.configure({
    options: {
      remarkPlugins: [remarkGfm, remarkKeepRaw as never],
      rules: RULES as unknown as Record<string, never>,
      remarkStringifyOptions: STRINGIFY as unknown as Record<string, never>,
    },
  }),
];
