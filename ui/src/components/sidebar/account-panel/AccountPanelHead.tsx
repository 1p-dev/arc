import type { ReactNode } from "react";
import { Contact } from "lucide-react";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";
import { onPanelLinkClick } from "./panel-link";

export interface AccountIdentityProps {
  /** The card's picture, the same node the sidebar's card shows. Decorative: the name beside it is the label. */
  userAvatar?: ReactNode;
  operatorName: string;
  operatorDescription?: string;
  className?: string;
}

/** The person's picture, name and line at the head of his own panel (desktop and phone sheet). */
export function AccountIdentity({ userAvatar, operatorName, operatorDescription, className }: AccountIdentityProps) {
  return (
    <div data-account-panel-head className={cn("flex min-w-0 flex-1 items-center gap-3", className)}>
      {/* The initials are sized for the card's 26px circle; here they take the body size. */}
      <span
        aria-hidden="true"
        className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full [corner-shape:round] bg-sidebar-primary text-sidebar-primary-foreground [&>span]:text-sm"
      >
        {userAvatar}
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
        <p className="w-full truncate text-[15px] font-semibold leading-snug text-sidebar-foreground">{operatorName}</p>
        {operatorDescription ? (
          <p className="w-full truncate text-xs leading-snug text-muted-foreground">{operatorDescription}</p>
        ) : null}
      </div>
    </div>
  );
}

export interface AccountContactCardLinkProps {
  operatorCardPath: string;
  onPick: (to: string) => void;
  /** True on a phone sheet: 44px touch target. */
  drawer?: boolean;
}

/** The link to the operator's own contact card in his own panel. */
export function AccountContactCardLink({
  operatorCardPath,
  onPick,
  drawer = false,
}: AccountContactCardLinkProps) {
  return (
    <Link
      to={operatorCardPath}
      data-account-panel-card
      onClick={(event) => onPanelLinkClick(event, operatorCardPath, onPick)}
      className={cn(
        "flex w-full items-center justify-center gap-2 rounded-[10px] border border-sidebar-border bg-card px-3 font-medium text-card-foreground shadow-surface transition-colors duration-150 hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
        drawer ? "min-h-11 text-sm" : "h-9 text-[13px]",
      )}
    >
      <Contact className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      Open your contact card
    </Link>
  );
}
