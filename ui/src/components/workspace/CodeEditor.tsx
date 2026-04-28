import { useEffect, useMemo, useState } from "react";
import Editor from "react-simple-code-editor";
import { cn } from "@/lib/utils";

// Reuse the same lazy hljs loader the viewer uses so we don't pay twice.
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

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface CodeEditorProps {
  value: string;
  onChange: (next: string) => void;
  mimeType: string;
  fileName?: string;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
}

export default function CodeEditor({
  value,
  onChange,
  mimeType,
  fileName,
  placeholder,
  className,
  autoFocus,
}: CodeEditorProps) {
  const language = useMemo(() => langFromMime(mimeType, fileName), [mimeType, fileName]);
  const [hljs, setHljs] = useState<HljsApi | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadHljs().then((api) => { if (!cancelled) setHljs(api); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const highlight = (code: string): string => {
    if (!hljs || language === "plaintext") return escapeHtml(code);
    try {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    } catch {
      return escapeHtml(code);
    }
  };

  const lineCount = useMemo(() => Math.max(1, value.split("\n").length), [value]);
  const lineNumbers = useMemo(
    () => Array.from({ length: lineCount }, (_, i) => i + 1).join("\n"),
    [lineCount],
  );

  return (
    <div className={cn("flex w-full font-mono text-[13px] leading-[1.6] text-foreground", className)}>
      <pre
        aria-hidden
        className="select-none whitespace-pre py-0 pr-3 text-right text-muted-foreground/50 tabular-nums shrink-0"
        style={{ minWidth: `${String(lineCount).length + 1}ch` }}
      >
        {lineNumbers}
      </pre>
      <div className="flex-1 min-w-0">
        <Editor
          value={value}
          onValueChange={onChange}
          highlight={highlight}
          padding={0}
          placeholder={placeholder}
          autoFocus={autoFocus}
          textareaClassName="hljs-textarea focus:outline-none"
          preClassName="hljs"
          style={{
            fontFamily: "inherit",
            fontSize: "inherit",
            lineHeight: "inherit",
            background: "transparent",
            minHeight: "100%",
          }}
        />
      </div>
    </div>
  );
}
