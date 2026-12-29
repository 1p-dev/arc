import type { ReactNode } from "react";
import { Contact, X } from "lucide-react";
import { Link } from "react-router-dom";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { SheetClose } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { onPanelLinkClick } from "./panel-link";

export interface AccountPanelHeadProps {
  drawer: boolean;
  /** The card's picture, the same node the sidebar's card shows. Decorative: the name beside it is the label. */
  userAvatar?: ReactNode;
  operatorName: string;
  operatorDescription?: string;
  /** The operator's own contact card (`OperatorIdentity.cardPath`). */
  operatorCardPath: string;
  onPick: (to: string) => void;
}

/**
 * The person at the top of the account panel: their picture, name and line, and the way to their own contact card
 * (operator, 2026-11-05: the name goes to the contact card, not Admin), with the panel's close beside them. The
 * close is a 32px round, reaching 44px under a finger.
 */
export function AccountPanelHead({
  drawer,
  userAvatar,
  operatorName,
  operatorDescription,
  operatorCardPath,
  onPick,
}: AccountPanelHeadProps) {
  return (
    <div data-account-panel-head className="flex items-start gap-3">
      {/* The initials are sized for the card's 26px circle; here they take the body size. */}
      <span
        aria-hidden="true"
        className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full [corner-shape:round] bg-sidebar-primary text-sidebar-primary-foreground [&>span]:text-sm"
      >
        {userAvatar}
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5 pt-0.5">
        <p className="w-full truncate text-base font-semibold leading-snug">{operatorName}</p>
        {operatorDescription ? (
          <p className="w-full truncate text-[13px] leading-snug text-muted-foreground">{operatorDescription}</p>
        ) : null}
        <Link
          to={operatorCardPath}
          data-account-panel-card
          onClick={(event) => onPanelLinkClick(event, operatorCardPath, onPick)}
          className={cn(
            "mt-2 inline-flex items-center gap-1.5 rounded-full [corner-shape:round] bg-[hsl(var(--tile-chip))] px-3 text-[13px] font-medium text-foreground transition-colors duration-150 hover:bg-[hsl(var(--admin-surface-hover))]",
            drawer ? "min-h-11" : "h-8",
          )}
        >
          <Contact className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={2} aria-hidden="true" />
          Open your contact card
        </Link>
      </div>
      <SheetClose asChild>
        <button
          type="button"
          aria-label="Close"
          data-account-panel-close
          // It touches the top of what scrolls, which would cut off a ring standing outside it.
          className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full [corner-shape:round] bg-[hsl(var(--tile-chip))] text-muted-foreground transition-colors duration-150 hover:bg-[hsl(var(--admin-surface-hover))] hover:text-foreground focus-visible:outline-offset-[-2px]"
        >
          <X className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
          {/* What scrolls cuts it off at the top, so it reaches the whole 44px downwards. */}
          <ShellTouchReach className="-bottom-3 top-0" />
        </button>
      </SheetClose>
    </div>
  );
}
