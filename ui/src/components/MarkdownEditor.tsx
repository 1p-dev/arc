/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useMemo, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Plate,
  PlateContent,
  PlateElement,
  ParagraphPlugin,
  createPlatePlugin,
  usePlateEditor,
  type PlateElementProps,
  useEditorRef,
  useEditorSelector,
  type PlateEditor,
} from "platejs/react";
import {
  BoldPlugin,
  ItalicPlugin,
  UnderlinePlugin,
  StrikethroughPlugin,
  CodePlugin,
  H1Plugin,
  H2Plugin,
  H3Plugin,
  BlockquotePlugin,
  HorizontalRulePlugin,
} from "@platejs/basic-nodes/react";
import {
  CodeBlockPlugin,
  CodeLinePlugin,
  CodeSyntaxPlugin,
} from "@platejs/code-block/react";
import { LinkPlugin } from "@platejs/link/react";
import { ListPlugin } from "@platejs/list/react";
import { MarkdownPlugin } from "@platejs/markdown";
import { TableCellHeaderPlugin, TableCellPlugin, TablePlugin, TableRowPlugin } from "@platejs/table/react";
import remarkGfm from "remark-gfm";
import { classifyMarkdownLink } from "@/components/workspace/resolveMarkdownLink";
import {
  Heading1,
  Heading2,
  Heading3,
  Bold,
  Italic,
  Underline,
  Strikethrough,
  Code,
  Quote,
  Minus,
  Pilcrow,
} from "lucide-react";
import { cn } from "@/lib/utils";

// -- Shared plugins -----------------------------------------------------------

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

type MdImage = { alt?: string | null; title?: string | null; url: string };

/** An image's alt text and its own title, each kept as written (the library's rule turned the alt into a title). */
const IMAGE_RULE = {
  deserialize: (node: MdImage) => ({
    caption: [{ text: node.alt ?? "" }],
    children: [{ text: "" }],
    type: "img",
    url: node.url,
    ...(node.title ? { title: node.title } : {}),
  }),
  serialize: (node: { caption?: { text: string }[]; title?: string; url: string }) => ({
    children: [
      {
        alt: node.caption?.map((part) => part.text).join("") || undefined,
        title: node.title ?? null,
        type: "image",
        url: node.url,
      },
    ],
    type: "paragraph",
  }),
};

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
  UnderlinePlugin,
  StrikethroughPlugin,
  CodePlugin,
  LinkPlugin,
  TablePlugin.withComponent(TableElement),
  TableRowPlugin.withComponent(TableRowElement),
  TableCellPlugin.withComponent(TableCellElement),
  TableCellHeaderPlugin.withComponent(TableHeaderCellElement),
  // GitHub-flavoured Markdown: tables, task lists, strikethrough and autolinks, as the chat and the read view parse it.
  ImagePlugin,
  MarkdownPlugin.configure({
    options: { remarkPlugins: [remarkGfm], rules: { img: IMAGE_RULE } as unknown as Record<string, never> },
  }),
];

// -- Hook: create a Plate editor with markdown support ------------------------

export function useMarkdownEditor(initialValue: string) {
  // Capture only the first initialValue so mounted editors don't re-seed
  // their content if the parent re-renders with a new prop. Use the
  // imperative API (setContent) to update content after mount.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stable = useMemo(() => initialValue, []);

  // Cast to PlateEditor: with the current platejs/@platejs/* version spread the
  // plugin-union generic fails to infer (TPlateEditor<V, P> collapses to never
  // and the return is widened to null), so we pin the editor to the base
  // PlateEditor type which exposes getApi/tf as used below.
  return usePlateEditor({
    plugins: MARKDOWN_EDITOR_PLUGINS,
    value: (editor) =>
      editor.getApi(MarkdownPlugin).markdown.deserialize(stable),
  }) as PlateEditor;
}

// -- Simple editor (read-only or basic edit, no external toolbar) -------------

interface MarkdownEditorProps {
  value: string;
  readOnly?: boolean;
  onChange?: (markdown: string) => void;
  className?: string;
  placeholder?: string;
}

export function MarkdownEditor({
  value,
  readOnly = true,
  onChange,
  className,
  placeholder,
}: MarkdownEditorProps) {
  const editor = useMarkdownEditor(value);
  const lastEmittedRef = useRef<string | null>(null);
  // Capture the value the editor was seeded with. Skip the sync effect when
  // value hasn't moved away from that initial value -- the editor is already
  // correct and calling setValue would trigger a lossy onChange round-trip.
  // This also handles React Strict Mode's double-invocation of effects.
  const initialValueRef = useRef(value);

  // Sync external value changes (e.g. switching tabs/files). The editor
  // reference is stable across renders so deliberately omit it from deps
  // to avoid re-running this sync on every editor identity check.
  useEffect(() => {
    if (editor && value !== initialValueRef.current && value !== lastEmittedRef.current) {
      try {
        const nodes = editor
          .getApi(MarkdownPlugin)
          .markdown.deserialize(value);
        editor.tf.setValue(nodes);
      } catch {
        // ignore deserialize errors on stale editors
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const handleChange = () => {
    if (onChange && editor) {
      try {
        const md = editor.getApi(MarkdownPlugin).markdown.serialize();
        lastEmittedRef.current = md;
        onChange(md);
      } catch {
        // ignore serialize errors
      }
    }
  };

  return (
    <Plate editor={editor} readOnly={readOnly} onChange={handleChange}>
      <PlateContent className={className} placeholder={placeholder} />
    </Plate>
  );
}

// -- Compound editor: wraps children in Plate context -------------------------
// Use this when you need the toolbar in a different DOM position to the editor.

interface MarkdownEditorRootProps {
  value: string;
  readOnly?: boolean;
  onChange?: (markdown: string) => void;
  /**
   * Focus the editor once it is drawn (the default). A fresh editor has no selection, so Slate puts the caret at the
   * start of the document and scrolls it into view: a surface that opens at the reader's place (the file tab) turns
   * this off and places the caret itself.
   */
  autoFocus?: boolean;
  children: ReactNode;
}

export function MarkdownEditorRoot({
  value,
  readOnly = false,
  onChange,
  autoFocus = true,
  children,
}: MarkdownEditorRootProps) {
  const editor = useMarkdownEditor(value);
  // Track the last value we emitted so we can ignore it coming back in.
  const lastEmittedRef = useRef<string | null>(null);
  // Capture the initial value so we can skip the sync effect on first run.
  // The editor is already seeded by useMarkdownEditor -- calling setValue again
  // would trigger a lossy onChange round-trip. Also works correctly under
  // React Strict Mode's double-invocation of effects.
  const initialValueRef = useRef(value);

  // Sync external value -- skip when it matches the initial seed or our own echo.
  // Editor identity is stable across renders, omit from deps deliberately.
  useEffect(() => {
    if (editor && value !== initialValueRef.current && value !== lastEmittedRef.current) {
      try {
        const nodes = editor
          .getApi(MarkdownPlugin)
          .markdown.deserialize(value);
        editor.tf.setValue(nodes);
      } catch { /* parse error — ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const handleChange = () => {
    if (onChange && editor) {
      try {
        const md = editor.getApi(MarkdownPlugin).markdown.serialize();
        lastEmittedRef.current = md;
        onChange(md);
      } catch { /* parse error — ignore */ }
    }
  };

  // Auto-focus
  useEffect(() => {
    if (!autoFocus) return;
    const t = setTimeout(() => editor.tf.focus({ edge: "end" }), 50);
    return () => clearTimeout(t);
  }, [editor, autoFocus]);

  return (
    <Plate editor={editor} readOnly={readOnly} onChange={handleChange}>
      {children}
    </Plate>
  );
}

export function MarkdownEditorContent({
  className,
  placeholder,
}: {
  className?: string;
  placeholder?: string;
}) {
  return <PlateContent className={className} placeholder={placeholder} />;
}

// -- Toolbar ------------------------------------------------------------------

const btnBase = cn(
  "inline-flex items-center justify-center rounded-xl",
  "h-7 min-w-7 px-1 text-xs font-medium",
  "text-muted-foreground transition-colors",
  "hover:bg-muted hover:text-foreground",
  "disabled:pointer-events-none disabled:opacity-50",
);

export function ToolbarSep() {
  return (
    <div className="mx-1.5 self-stretch flex items-center">
      <div className="w-px h-4 bg-border" />
    </div>
  );
}

export function MarkButton({
  mark,
  children,
  title,
}: {
  mark: string;
  children: ReactNode;
  title: string;
}) {
  const editor = useEditorRef();
  const active = useEditorSelector(
    (editor) => {
      const marks = editor.api.marks();
      return marks ? !!marks[mark] : false;
    },
    [mark],
  );

  return (
    <button
      type="button"
      className={cn(btnBase, active && "bg-accent text-accent-foreground")}
      onMouseDown={(e) => {
        e.preventDefault();
        editor.tf.toggleMark(mark);
      }}
      title={title}
    >
      {children}
    </button>
  );
}

export function BlockButton({
  type,
  children,
  title,
}: {
  type: string;
  children: ReactNode;
  title: string;
}) {
  const editor = useEditorRef();
  const active = useEditorSelector(
    (editor) =>
      editor.api.some({
        match: { type },
      }),
    [type],
  );

  return (
    <button
      type="button"
      className={cn(btnBase, active && "bg-accent text-accent-foreground")}
      onMouseDown={(e) => {
        e.preventDefault();
        editor.tf.toggleBlock(type);
      }}
      title={title}
    >
      {children}
    </button>
  );
}

export function EditorToolbar() {
  const editor = useEditorRef();

  return (
    <div className="flex items-center gap-0.5">
      <BlockButton type="p" title="Paragraph">
        <Pilcrow className="w-3.5 h-3.5" />
      </BlockButton>
      <BlockButton type="h1" title="Heading 1">
        <Heading1 className="w-3.5 h-3.5" />
      </BlockButton>
      <BlockButton type="h2" title="Heading 2">
        <Heading2 className="w-3.5 h-3.5" />
      </BlockButton>
      <BlockButton type="h3" title="Heading 3">
        <Heading3 className="w-3.5 h-3.5" />
      </BlockButton>

      <ToolbarSep />

      <MarkButton mark="bold" title="Bold (Ctrl+B)">
        <Bold className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="italic" title="Italic (Ctrl+I)">
        <Italic className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="underline" title="Underline (Ctrl+U)">
        <Underline className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="strikethrough" title="Strikethrough">
        <Strikethrough className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="code" title="Inline code">
        <Code className="w-3.5 h-3.5" />
      </MarkButton>

      <ToolbarSep />

      <BlockButton type="blockquote" title="Blockquote">
        <Quote className="w-3.5 h-3.5" />
      </BlockButton>
      <button
        type="button"
        className={btnBase}
        onMouseDown={(e) => {
          e.preventDefault();
          editor.tf.insertNodes({
            type: "hr",
            children: [{ text: "" }],
          });
        }}
        title="Horizontal rule"
      >
        <Minus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

// -- Helpers ------------------------------------------------------------------

export function serializeFromEditor(
  editor: ReturnType<typeof usePlateEditor>,
): string {
  return editor.getApi(MarkdownPlugin).markdown.serialize();
}