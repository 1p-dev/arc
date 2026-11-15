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

import { MessageCircleQuestion, Send, Sparkles } from "lucide-react";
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
      title={title ?? "Help with this page"}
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

/**
 * The assist pill: how every "hand this to the assistant" button looks.
 *
 * Exported because the affordance appears as more than one kind of action --
 * explaining a page, updating routing -- and three copies of these classes had
 * already started to differ in height. h-8 is the repo's standard control height, and
 * matches the icon buttons it sits beside in a header row.
 *
 * On a touch screen it takes a 44px press and still looks 32px (dev-skills/ui-responsive,
 * hit areas). The house's press layer, an absolute child reaching past the control, cannot
 * work here: the shine's `overflow: hidden` clips it, and taps with it. So the pill's own box
 * grows instead: a 6px transparent border all round (44px tall), the paint clipped to the
 * padding box, the hairline drawn inside it as an inset shadow, and -6px margins giving the
 * extra back, so the row lays out as before (13px of padding where the 1px border and 12px
 * of padding were, so the drawn pill keeps its width too). The overflow clip follows the padding
 * box's corners (22 less 6 is 16, a round end on 32px), so the shine stays inside the pill.
 */
const ASSIST_PILL_TOUCH_REACH =
  "[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:-m-1.5 "
  + "[@media(pointer:coarse)]:px-[13px] [@media(pointer:coarse)]:border-[6px] [@media(pointer:coarse)]:border-transparent "
  + "[@media(pointer:coarse)]:bg-clip-padding [@media(pointer:coarse)]:shadow-[inset_0_0_0_1px_hsl(var(--brand-icon)/0.3)]";

export const ASSIST_PILL_CLASS =
  "assist-shine inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-brand-icon/30 "
  + "bg-background px-3 text-xs font-medium text-brand-icon transition-colors hover:bg-brand-icon/10 "
  + "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring "
  + ASSIST_PILL_TOUCH_REACH;

interface AssistExplainButtonProps {
  /** What the panel should answer. Write it as the operator would ask it. */
  prompt: string;
  /** Tooltip; defaults to a generic one. */
  title?: string;
  /** Label; defaults to "Explain more". */
  children?: ReactNode;
  className?: string;
}

/**
 * The standard "this page can explain itself" button: a pill that opens the
 * side panel already asking the question.
 *
 * One definition so the affordance reads the same everywhere it appears -- an
 * operator who learns it on one page recognises it on the next. It shines
 * twice as the page arrives (see .assist-shine) because a button that never
 * moves is a button nobody notices, then rests, since an idle page commits
 * nothing (private-repo/1p/plans/ui-shell/ B50); the sweep is compositor-only and respects
 * prefers-reduced-motion.
 */
/**
 * Appended to every explain prompt, so the answer ends somewhere useful.
 *
 * An explanation on its own leaves the operator to work out what to do with
 * it. The assistant can act on most of these surfaces, and the page cannot
 * say so as well as the assistant can, so every question closes by asking.
 * Written once here rather than at the end of twenty page prompts.
 */
const EXPLAIN_FOLLOW_UP =
  " Then tell me what you can do for me here, and what you would need from me to do it.";

export function AssistExplainButton({
  prompt,
  title,
  children = "Explain more",
  className,
}: AssistExplainButtonProps) {
  return (
    <AssistPromptButton
      prompt={`${prompt.trimEnd()}${EXPLAIN_FOLLOW_UP}`}
      title={title ?? "Help with this page"}
      icon={<Sparkles aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
      className={className ?? ASSIST_PILL_CLASS}
    >
      {children}
    </AssistPromptButton>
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
