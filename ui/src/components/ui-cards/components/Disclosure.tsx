/**
 * Disclosure: a labelled toggle with a rotating chevron that reveals a child.
 * Built on the shadcn Collapsible (Radix: `aria-expanded`, `aria-controls`).
 * The body's height is measured and animated by a bounce-0 spring written to
 * the DOM as whole pixels, so whatever sits below never lands on a half
 * pixel; `auto` once open, `visibility: hidden` once closed, instant under
 * reduced motion. Clicks inside never bubble to a selectable parent.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { animate } from "framer-motion";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { RevealScope } from "./form-context-b";
import { useReduce } from "./motion";
import { weightStyle, type ComponentProps } from "./types";

export interface DisclosureProps {
  summary: string;
  /** The revealed child, rendered by the host. */
  child?: ReactNode;
  open?: boolean;
}

export default function Disclosure({ summary, child, open, children, accessibility, weight, density }: ComponentProps<DisclosureProps>) {
  const reduce = useReduce();
  const [isOpen, setOpen] = useState(open === true);
  const [collapsed, setCollapsed] = useState(open !== true);
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const lastProp = useRef(open);
  const mounted = useRef(false);

  // A bound `open` that changes after mount (the agent's ui_update) moves the disclosure too.
  useEffect(() => {
    if (lastProp.current !== open) {
      lastProp.current = open;
      setOpen(open === true);
    }
  }, [open]);

  useLayoutEffect(() => {
    const el = box.current;
    const content = inner.current;
    if (!el || !content) return;
    if (!mounted.current) {
      mounted.current = true;
      el.style.height = isOpen ? "auto" : "0px";
      setCollapsed(!isOpen);
      return;
    }
    const to = isOpen ? content.offsetHeight : 0;
    const from = el.style.height === "auto" ? el.offsetHeight : parseFloat(el.style.height) || 0;
    if (isOpen) setCollapsed(false);
    if (reduce) {
      el.style.height = isOpen ? "auto" : "0px";
      if (!isOpen) setCollapsed(true);
      return;
    }
    const controls = animate(from, to, {
      type: "spring",
      visualDuration: 0.3,
      bounce: 0,
      onUpdate: (value) => {
        el.style.height = `${Math.round(value)}px`;
      },
      onComplete: () => {
        if (isOpen) el.style.height = "auto";
        else setCollapsed(true);
      },
    });
    return () => controls.stop();
  }, [isOpen, reduce]);

  // A row bound to a summary only some items carry (a place with hours) shows no empty toggle for the others.
  if (typeof summary !== "string" || summary.trim() === "") return null;
  return (
    <Collapsible open={isOpen} onOpenChange={setOpen} className="uc-disc" data-view="Disclosure" style={weightStyle(weight)} data-density={density}>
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
