import { useRef, useState, type ReactElement, type ReactNode } from "react";

import { useFreshHoverDelay } from "@/components/ui/fresh-hover-intent";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

interface ComposerActionTooltipProps {
  children: ReactElement;
  icon: ReactNode;
  title: string;
  description: ReactNode;
  badge?: string;
  panelClassName?: string;
  descriptionBelowHeader?: boolean;
  /** Hover delay before the card shows. Icon-only actions keep the quick 300ms
   *  default; see EXPANDING_CONTROL_TOOLTIP_DELAY_MS for controls that open. */
  delayMs?: number;
  /** Keep the card closed -- set while the control's own menu is open, so the
   *  explanation does not sit on top of the thing it explains. */
  suppressed?: boolean;
}

/**
 * How long after a control's menu closes an open request is treated as the
 * menu handing focus back rather than as the operator asking. Radix returns
 * focus to the trigger as a menu closes, and a tooltip opens on focus with no
 * delay, so picking a model popped the card up over the chip at once. The
 * hand-back lands within a frame or two; a real hover waits out the full delay
 * and so always arrives after this.
 */
export const MENU_CLOSE_FOCUS_GRACE_MS = 300;

/**
 * The hover delay for a control that opens a menu (the model, effort and agent
 * pickers): the ordinary tooltip delay, Radix's 700ms default and what every
 * other tooltip in the app waits. An icon-only action has nothing on its face
 * but the icon, so its card earns the quick 300ms; a picker already shows its
 * value and opens on a click, so a card arriving as fast would flash up on the
 * way to that click.
 */
export const EXPANDING_CONTROL_TOOLTIP_DELAY_MS = 700;

export function ComposerActionTooltipPanel({
  icon,
  title,
  description,
  badge,
  panelClassName,
  descriptionBelowHeader,
}: Omit<ComposerActionTooltipProps, "children">) {
  const iconPanel = (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
      {icon}
    </span>
  );
  const heading = (
    <div className="flex min-w-0 items-center gap-2">
      <span className="text-sm font-semibold leading-5 text-popover-foreground">{title}</span>
      {badge ? (
        <span className="rounded-full border border-primary/20 bg-primary/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase leading-none tracking-wide text-primary">
          {badge}
        </span>
      ) : null}
    </div>
  );

  return (
    <div
      className={cn(
        "w-60 max-w-[calc(100vw-2rem)] py-1 text-left",
        descriptionBelowHeader ? "block" : "flex items-start gap-3",
        panelClassName,
      )}
    >
      {descriptionBelowHeader ? (
        <>
          <div className="flex items-center gap-3">
            {iconPanel}
            {heading}
          </div>
          <div className="mt-2 text-xs leading-4 text-muted-foreground">{description}</div>
        </>
      ) : (
        <>
          {iconPanel}
          <div className="min-w-0 flex-1">
            {heading}
            <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{description}</div>
          </div>
        </>
      )}
    </div>
  );
}

/** Portalled rich tooltip shared by icon-only composer actions. */
export function ComposerActionTooltip({
  children,
  icon,
  title,
  description,
  badge,
  panelClassName,
  descriptionBelowHeader,
  delayMs = 300,
  suppressed = false,
}: ComposerActionTooltipProps) {
  const hoverDelayMs = useFreshHoverDelay(delayMs);
  // What Radix believes, mirrored faithfully. Refusing an open request here
  // would not undo it: Radix tells its provider a card opened as it ASKS, which
  // switches the hover delay off, and a card that never opens never closes, so
  // the delay never came back and the next hover popped the card instantly.
  // Letting Radix open and close honestly keeps that bookkeeping straight; the
  // card is only drawn when `revealed` says so.
  const [open, setOpen] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Stamped during render, not in an effect: the menu's focus hand-back runs
  // as its content unmounts, which can land before an effect of ours would.
  const wasSuppressedRef = useRef(suppressed);
  const releasedAtRef = useRef(0);
  if (wasSuppressedRef.current && !suppressed) releasedAtRef.current = Date.now();
  wasSuppressedRef.current = suppressed;

  const clearRevealTimer = () => {
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
    revealTimerRef.current = null;
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    clearRevealTimer();
    if (!next) {
      setRevealed(false);
      return;
    }
    // An open that arrives while the menu is up, or as the closing menu hands
    // focus back, stays hidden: it is Radix reacting to the menu, not the
    // operator asking. It stays hidden for as long as Radix holds it open.
    const stale = suppressed || Date.now() - releasedAtRef.current < MENU_CLOSE_FOCUS_GRACE_MS;
    setRevealed(!stale);
  };

  // A hidden-but-open card cannot be reopened by hovering -- Radix thinks it is
  // already showing -- so a hover over it earns the full delay here instead.
  const handlePointerEnter = () => {
    if (!open || revealed || suppressed) return;
    clearRevealTimer();
    revealTimerRef.current = setTimeout(() => setRevealed(true), hoverDelayMs);
  };

  return (
    <TooltipProvider delayDuration={hoverDelayMs}>
      <Tooltip open={open} onOpenChange={handleOpenChange}>
        <TooltipTrigger asChild onPointerEnter={handlePointerEnter} onPointerLeave={clearRevealTimer}>
          {children}
        </TooltipTrigger>
        {revealed && !suppressed ? (
        <TooltipContent side="top" arrow className="p-3">
          <ComposerActionTooltipPanel
            icon={icon}
            title={title}
            description={description}
            badge={badge}
            panelClassName={panelClassName}
            descriptionBelowHeader={descriptionBelowHeader}
          />
        </TooltipContent>
        ) : null}
      </Tooltip>
    </TooltipProvider>
  );
}
