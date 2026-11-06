/**
 * UserPromptCard -- an old `user_prompt` form in chat history, drawn read-only.
 *
 * The tool is retired (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md, ruling 48): agents ask
 * with cards (`ui_show`). Old chats still carry its calls, so the question is
 * drawn as it was asked: the title, the description, and each field's label
 * with its options. There is nothing to fill in and nothing to send, so no new
 * message ever carries the old answer marker. The answer, when there was one,
 * is the user message that follows, drawn by UserPromptResponseCard.
 *
 * The arguments are unvalidated model output off a persisted tool call (#372):
 * they are normalised before use, and a form with nothing readable draws a
 * short notice, or nothing at all once the call settled with an error.
 */

import { useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { Lock, MessageSquare } from "lucide-react";
import { cn } from "@/lib/utils";

// LLMs sometimes emit JSON-escaped prose into these description strings (literal
// "\n", "\t", "\uXXXX") instead of real characters. Decode the common escapes so
// the text reads right; backslash-free prose is left untouched.
function decodeJsonEscapes(s: string): string {
  if (!s.includes("\\")) return s;
  return s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\r/g, "");
}

// Lightweight markdown renderer for description text. Links open in a new tab.
function MarkdownText({ text, className }: { text: string; className?: string }) {
  const decoded = useMemo(() => decodeJsonEscapes(text), [text]);
  return (
    <div
      className={cn(
        "[&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul]:my-1 [&_ol]:my-1 [&_li]:my-0",
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={{
          a: ({ href, children, node: _node, ...props }) => (
            <a
              {...props}
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-primary underline underline-offset-2 hover:text-primary/80"
            >
              {children}
            </a>
          ),
          code: ({ children }) => (
            <code className="text-[11px] bg-muted px-1 py-0.5 rounded">{children}</code>
          ),
          // A block wraps rather than scrolls, as the chat's own code blocks do
          // (thread/markdown.tsx, CodeBlock): `<pre>` keeps `white-space: pre`
          // by default, and a proposed skill's long lines widened the card and
          // the whole chat with it (2026-10-09). Its code drops the inline chip.
          pre: ({ children }) => (
            <pre className="my-1 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded bg-muted px-2 py-1.5 font-mono text-[11px] [&_code]:bg-transparent [&_code]:p-0">
              {children}
            </pre>
          ),
        }}
      >
        {decoded}
      </ReactMarkdown>
    </div>
  );
}

const FIELD_TYPES: ReadonlySet<string> = new Set(["text", "choice", "multi-choice", "confirm", "secret", "key-value"]);

interface HistoryField {
  type: string;
  id: string;
  label: string;
  options: string[];
}

export interface UserPromptArgs {
  title?: string;
  description?: string;
  /**
   * Unvalidated model output off a persisted tool call, NOT a trusted field
   * list -- run it through `historyFields` before use. Typing it as an array
   * is what let a `{ item: ... }` payload reach a `for...of` and black out the
   * chat (#372).
   */
  fields?: unknown;
}

export interface UserPromptResult {
  promptId?: string;
  status?: string;
}

export interface UserPromptCardProps {
  /** Tool call args (the form as the agent asked it). */
  args: UserPromptArgs;
  /** Parsed tool result, when there is one. */
  result?: UserPromptResult;
}

function optionLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((option) =>
      option && typeof option === "object" && typeof (option as { label?: unknown }).label === "string"
        ? (option as { label: string }).label
        : "",
    )
    .filter((label) => label.length > 0);
}

/** The fields the history card can draw: an object with a string id and a known type. */
function historyFields(raw: unknown): HistoryField[] {
  if (!Array.isArray(raw)) return [];
  const fields: HistoryField[] = [];
  for (const field of raw) {
    if (!field || typeof field !== "object" || Array.isArray(field)) continue;
    const candidate = field as Record<string, unknown>;
    if (typeof candidate.id !== "string" || candidate.id.length === 0) continue;
    if (typeof candidate.type !== "string" || !FIELD_TYPES.has(candidate.type)) continue;
    fields.push({
      type: candidate.type,
      id: candidate.id,
      label: typeof candidate.label === "string" && candidate.label.trim() ? candidate.label : candidate.id,
      options: optionLabels(candidate.options),
    });
  }
  return fields;
}

export function UserPromptCard({ args, result }: UserPromptCardProps) {
  const fields = useMemo(() => historyFields(args.fields), [args.fields]);
  const title = typeof args.title === "string" && args.title.trim() ? args.title : undefined;
  const description = typeof args.description === "string" && args.description.trim() ? args.description : undefined;

  if (fields.length === 0) {
    // A call that settled with an error never reached the operator: draw nothing.
    if (result && result.status !== "waiting") return null;
    return (
      <div
        role="status"
        className="my-2 rounded-lg border border-border bg-muted/20 px-4 py-3 text-xs text-muted-foreground"
      >
        This question could not be displayed because the agent sent it in an unreadable format.
      </div>
    );
  }

  return (
    <div
      role="group"
      aria-label={title ?? "Agent question"}
      data-user-prompt="history"
      className="my-2 rounded-lg border border-border/70 bg-muted/20 px-4 py-3 text-sm"
    >
      {title ? (
        <div className="flex items-center gap-2 font-medium text-foreground">
          <MessageSquare className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <span>{title}</span>
        </div>
      ) : null}
      {description ? <MarkdownText text={description} className="mt-1 text-xs text-muted-foreground" /> : null}
      <ul className={cn("space-y-1.5", title || description ? "mt-2" : undefined)}>
        {fields.map((field) => (
          <li key={field.id}>
            <div className="flex items-center gap-1.5 text-foreground">
              {field.type === "secret" ? (
                <Lock className="h-3.5 w-3.5 text-muted-foreground" aria-label="Secret" />
              ) : null}
              <span>{field.label}</span>
            </div>
            {field.options.length > 0 ? (
              <div className="text-xs text-muted-foreground">{field.options.join(" · ")}</div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
