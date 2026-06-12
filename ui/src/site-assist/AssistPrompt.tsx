// ---------------------------------------------------------------------------
// Site Assist -- in-page opening-prompt affordances
// ---------------------------------------------------------------------------
//
// Page designers can drop any number of these anywhere on a covered surface:
//
//   <AssistPromptButton promptId="choose-model" />          predefined prompt
//   <AssistPromptButton prompt={`Why is ${name} down?`} />  computed on the fly
//   <AssistPromptInput />                                   operator types one
//
// All of them open the panel and route through openWithPrompt, so every
// message carries the active definition's Site context. `mode="draft"`
// prefills the composer instead of sending.

import { MessageCircleQuestion, Send } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSiteAssist, type AssistPromptMode } from "./SiteAssistContext";

interface AssistPromptButtonProps {
  /** Id of a predefined prompt on the active definition. */
  promptId?: string;
  /** Free or computed prompt text (used when promptId is not given). */
  prompt?: string;
  /** send (default) fires immediately; draft prefills the composer. */
  mode?: AssistPromptMode;
  /** Custom label; defaults to the predefined prompt's label. */
  children?: ReactNode;
  /** Custom leading icon; defaults to the assist chat icon. */
  icon?: ReactNode;
  className?: string;
  title?: string;
}

export function AssistPromptButton({
  promptId,
  prompt,
  mode,
  children,
  icon,
  className,
  title,
}: AssistPromptButtonProps) {
  const { openWithPrompt, activeDefinition } = useSiteAssist();
  const predefined = promptId
    ? activeDefinition.prompts?.find((p) => p.id === promptId)
    : undefined;
  const label = children ?? predefined?.label ?? prompt;
  if (!label || (!promptId && !prompt)) return null;

  return (
    <button
      type="button"
      onClick={() =>
        promptId
          ? openWithPrompt({ promptId }, mode ? { mode } : undefined)
          : openWithPrompt(prompt!, mode ? { mode } : undefined)
      }
      title={title ?? "Ask the site assistant"}
      className={
        className ??
        "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary/10 text-primary text-xs font-medium hover:bg-primary/20 transition-colors"
      }
    >
      {icon ?? <MessageCircleQuestion className="w-3.5 h-3.5 shrink-0" />}
      {label}
    </button>
  );
}

interface AssistPromptInputProps {
  /** Label on the collapsed button and placeholder of the expanded input. */
  placeholder?: string;
  mode?: AssistPromptMode;
  className?: string;
}

/** A small click-to-expand input: the operator types a question, submit opens
 *  the panel and sends it with the page's Site context attached. */
export function AssistPromptInput({
  placeholder = "Ask the assistant…",
  mode = "send",
  className,
}: AssistPromptInputProps) {
  const { openWithPrompt } = useSiteAssist();
  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (expanded) inputRef.current?.focus();
  }, [expanded]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    openWithPrompt(trimmed, { mode });
    setText("");
    setExpanded(false);
  };

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className={
          className ??
          "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary/10 text-primary text-xs font-medium hover:bg-primary/20 transition-colors"
        }
      >
        <MessageCircleQuestion className="w-3.5 h-3.5 shrink-0" />
        {placeholder}
      </button>
    );
  }

  return (
    <form
      onSubmit={submit}
      className={
        className ??
        "inline-flex items-center gap-1 pl-3 pr-1 py-1 rounded-full border border-primary/30 bg-background"
      }
    >
      <input
        ref={inputRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setText("");
            setExpanded(false);
          }
        }}
        onBlur={() => {
          if (!text.trim()) setExpanded(false);
        }}
        placeholder={placeholder}
        className="w-56 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
      />
      <button
        type="submit"
        disabled={!text.trim()}
        title="Send to the site assistant"
        className="w-6 h-6 rounded-full flex items-center justify-center text-primary hover:bg-primary/10 disabled:opacity-40 transition-colors"
      >
        <Send className="w-3.5 h-3.5" />
      </button>
    </form>
  );
}
