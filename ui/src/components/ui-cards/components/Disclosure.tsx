/**
 * Disclosure: a labelled toggle with a rotating chevron that reveals a child.
 * Built on the shadcn Collapsible (Radix: `aria-expanded`, `aria-controls`).
 * The body's height is measured and animated by a bounce-0 spring written to
 * the DOM as whole pixels (reveal.ts, shared with a choice row's detail), so
 * whatever sits below never lands on a half pixel; `auto` once open,
 * `visibility: hidden` once closed, instant under reduced motion. Clicks
 * inside never bubble to a selectable parent. It draws nothing with no summary
 * or with nothing in its body (DECISIONS 79): a toggle that opens onto nothing
 * is noise, as "Fare rules" was on a fare that came with no rules.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { RevealScope } from "./form-context-b";
import { SPRING } from "./motion";
import { useHeightReveal } from "./reveal";
import { weightStyle, type ComponentProps } from "./types";

export interface DisclosureProps {
  summary: string;
  /** The revealed child, rendered by the host. */
  child?: ReactNode;
  open?: boolean;
}

export default function Disclosure({ summary, child, open, children, accessibility, weight, density }: ComponentProps<DisclosureProps>) {
  const [isOpen, setOpen] = useState(open === true);
  const { box, inner, collapsed, empty } = useHeightReveal(isOpen, SPRING.visualDuration);
  const lastProp = useRef(open);

  // A bound `open` that changes after mount (the agent's ui_update) moves the disclosure too.
  useEffect(() => {
    if (lastProp.current !== open) {
      lastProp.current = open;
      setOpen(open === true);
    }
  }, [open]);

  // A row bound to a summary only some items carry (a place with hours) shows no empty toggle for the others.
  if (typeof summary !== "string" || summary.trim() === "") return null;
  // A body with nothing in it draws nothing; it stays mounted, hidden, so it comes back when it gains something.
  return (
    <Collapsible
      open={isOpen}
      onOpenChange={setOpen}
      className="uc-disc"
      data-view="Disclosure"
      style={weightStyle(weight)}
      data-density={density}
      hidden={empty || undefined}
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="uc-disc-btn"
          aria-label={accessibility?.label}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <span className="uc-disc-chev" aria-hidden="true">
            <ChevronRight className="uc-icon" data-size="sm" strokeWidth={2} />
          </span>
          {summary}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent forceMount asChild>
        <div ref={box} className="uc-disc-body" data-collapsed={collapsed ? "true" : undefined} onClick={(event) => event.stopPropagation()}>
          <div ref={inner} className="uc-disc-inner">
            {/* The body stays mounted while closed, so a field in it stays registered; a held-back submit opens it. */}
            <RevealScope reveal={() => setOpen(true)}>{child ?? children}</RevealScope>
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
