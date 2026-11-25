import { useEffect, useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import { cn } from "@/lib/utils";
import { anchorScroller, sourceRange } from "@/lib/reading-anchor/dom";
import { lineRanges } from "@/lib/reading-anchor/source-text";

// Lazy-loaded highlight.js core. Imported once per page-life via a shared
// promise so multiple CodeViewer instances don't trigger duplicate fetches.
type HljsApi = typeof import("highlight.js").default;
let hljsPromise: Promise<HljsApi> | null = null;

async function loadHljs(): Promise<HljsApi> {
  if (!hljsPromise) {
    hljsPromise = (async () => {
      const [
        { default: hljs },
        { default: javascript },
        { default: typescript },
        { default: json },
        { default: xml },
        { default: css },
        { default: bash },
        { default: python },
        { default: yaml },
        { default: markdown },
      ] = await Promise.all([
        import("highlight.js/lib/core"),
        import("highlight.js/lib/languages/javascript"),
        import("highlight.js/lib/languages/typescript"),
        import("highlight.js/lib/languages/json"),
        import("highlight.js/lib/languages/xml"),
        import("highlight.js/lib/languages/css"),
        import("highlight.js/lib/languages/bash"),
        import("highlight.js/lib/languages/python"),
        import("highlight.js/lib/languages/yaml"),
        import("highlight.js/lib/languages/markdown"),
      ]);
      hljs.registerLanguage("javascript", javascript);
      hljs.registerLanguage("typescript", typescript);
      hljs.registerLanguage("json", json);
      hljs.registerLanguage("xml", xml);
      hljs.registerLanguage("html", xml);
      hljs.registerLanguage("css", css);
      hljs.registerLanguage("bash", bash);
      hljs.registerLanguage("shell", bash);
      hljs.registerLanguage("python", python);
      hljs.registerLanguage("yaml", yaml);
      hljs.registerLanguage("markdown", markdown);
      // Light, friendly theme.
      await import("highlight.js/styles/atom-one-light.css");
      return hljs;
    })();
  }
  return hljsPromise;
}

function langFromMime(mime: string, fileName?: string): string {
  const ext = fileName?.split(".").pop()?.toLowerCase();
  if (ext) {
    switch (ext) {
      case "js": case "mjs": case "cjs": case "jsx": return "javascript";
      case "ts": case "tsx": return "typescript";
      case "json": case "jsonc": return "json";
      case "html": case "htm": case "xml": case "svg": return "xml";
      case "css": case "scss": case "less": return "css";
      case "sh": case "bash": case "zsh": return "bash";
      case "py": return "python";
      case "yml": case "yaml": return "yaml";
      case "md": case "markdown": return "markdown";
    }
  }
  if (mime.includes("json")) return "json";
  if (mime.includes("javascript")) return "javascript";
  if (mime.includes("typescript")) return "typescript";
  if (mime.includes("xml") || mime === "text/html") return "xml";
  if (mime.includes("css")) return "css";
  if (mime.includes("yaml")) return "yaml";
  if (mime.includes("python")) return "python";
  if (mime.includes("sh") || mime.includes("shell")) return "bash";
  return "plaintext";
}

interface CodeViewerProps {
  content: string;
  mimeType: string;
  fileName?: string;
  className?: string;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export default function CodeViewer({ content, mimeType, fileName, className }: CodeViewerProps) {
  const language = useMemo(() => langFromMime(mimeType, fileName), [mimeType, fileName]);

  // For JSON, pretty-print before highlighting.
  const displayed = useMemo(() => {
    if (language !== "json") return content;
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      return content;
    }
  }, [content, language]);

  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadHljs().then((hljs) => {
      if (cancelled) return;
      try {
        const html = language === "plaintext"
          ? escapeHtml(displayed)
          : hljs.highlight(displayed, { language, ignoreIllegals: true }).value;
        setHighlighted(html);
      } catch {
        setHighlighted(escapeHtml(displayed));
      }
    }).catch(() => {
      if (!cancelled) setHighlighted(escapeHtml(displayed));
    });
    return () => { cancelled = true; };
  }, [displayed, language]);

  // Split highlighted output line-by-line so each row gets its own line-number
  // gutter cell that stays top-aligned when the code line wraps.
  // Multi-line spans (block comments, template literals) are preserved by
  // closing open spans at end-of-line and reopening them on the next.
  const lines = useMemo<string[]>(() => {
    const source = highlighted ?? escapeHtml(displayed);
    const raw = source.split("\n");
    const stack: string[] = [];
    return raw.map((line) => {
      const prefix = stack.join("");
      const re = /<span\s[^>]*>|<\/span>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) {
        if (m[0].startsWith("<span")) stack.push(m[0]);
        else stack.pop();
      }
      const suffix = "</span>".repeat(stack.length);
      return prefix + line + suffix;
    });
  }, [highlighted, displayed]);

  const handleCopy = () => {
    navigator.clipboard.writeText(displayed);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const gutterDigits = String(lines.length).length;
  // Each row says where its line is in the file, so a file tab keeps the reader's place when it swaps this view for
  // the editor and back. Not for JSON shown pretty-printed, whose rows are not the file's lines.
  const rows = useMemo(() => (displayed === content ? lineRanges(content) : null), [displayed, content]);

  return (
    <div className={cn("relative h-full w-full overflow-hidden flex flex-col bg-transparent", className)}>
      <div className="absolute top-2 right-2 z-10 flex items-center gap-1.5">
        <span className="rounded-xl border border-border bg-background/80 backdrop-blur px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground shadow-sm">
          {language}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex h-7 w-7 items-center justify-center rounded-xl border border-border bg-background/80 backdrop-blur text-muted-foreground hover:text-foreground hover:bg-background transition-colors cursor-pointer shadow-sm"
          title="Copy"
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </div>
      <QuietScroller axis="both" frameClassName="flex-1" className="overflow-auto" {...anchorScroller}>
        <div className={`hljs language-${language} font-mono text-[13px] leading-[1.6] !bg-transparent !p-0`}>
          {lines.map((line, i) => (
            <div key={i} className="flex items-start" {...(rows?.[i] ? sourceRange(rows[i].start, rows[i].end) : {})}>
              <span
                aria-hidden
                className="select-none pr-3 text-right text-muted-foreground/50 tabular-nums shrink-0"
                style={{ minWidth: `${gutterDigits + 1}ch` }}
              >
                {i + 1}
              </span>
              <code
                className="flex-1 whitespace-pre-wrap break-words min-w-0 text-foreground"
                style={{ overflowWrap: "anywhere" }}
                // biome-ignore lint/security/noDangerouslySetInnerHtml: highlight.js output from local content
                dangerouslySetInnerHTML={{ __html: line.length === 0 ? "&nbsp;" : line }}
              />
            </div>
          ))}
        </div>
      </QuietScroller>
    </div>
  );
}
