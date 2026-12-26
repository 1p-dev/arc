import { forwardRef, type ButtonHTMLAttributes } from "react";
import { useInRouterContext } from "react-router-dom";
import { Inbox as InboxTray } from "lucide-react";
import { SEGMENT_ICON_STROKE, ShellTouchReach } from "@/components/shell/corner-segments";
import { INBOX_BADGE_FILL, type InboxBadge } from "@/components/inbox-unified/inbox-badge";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { InboxPhoneSheet } from "@/components/inbox-unified/InboxSurfaces";
import { useInboxPageToList } from "@/components/inbox-unified/inbox-back";
import { openInbox } from "@/lib/inbox/inbox-open";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import type { BellStatus } from "@/mobile/BellSheet";

type TrayButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  badge: InboxBadge | null;
  /** A status alert on a phone (a provider alert, memory or CPU near its ceiling): a red dot of its own, never counted. */
  statusAlert?: boolean;
  shouldFlash: boolean;
  flashKey: string;
};

/** "Inbox, 2 unread, 5 waiting for you, status alert": what the badge says in words, and the dot when it shows. */
function trayLabel(badge: InboxBadge | null, statusAlert: boolean): string {
  const parts = ["Inbox"];
  if (badge) parts.push(badge.words);
  if (statusAlert) parts.push("status alert");
  return parts.join(", ");
}

/**
 * The corner's Inbox icon: the floating row's 32px circle with the inbox tray, the same mark as the sidebar's Inbox
 * row. The badge is about what needs the operator (Needs you) and nothing else, on a phone as on a desktop: red with
 * the unread ones, the regular colour once all are read (`inbox-badge.ts`), none with nothing waiting. On a phone a
 * status alert is a red dot of its own, with no number. A new arrival shakes the icon and rings the circle three times,
 * then stops (B50).
 */
const TrayButton = forwardRef<HTMLButtonElement, TrayButtonProps>(function TrayButton(
  { badge, statusAlert = false, shouldFlash, flashKey, className, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      data-shell-bell=""
      data-inbox-tray=""
      className={cn(
        "group relative flex items-center justify-center transition-all",
        // The floating row's surface (.shell-float, B34) as a 32px circle.
        "shell-float w-8",
        "text-foreground hover:bg-accent data-[state=open]:bg-accent",
        className,
      )}
      aria-label={trayLabel(badge, statusAlert)}
      title="Inbox"
      {...props}
    >
      {/* The shake moves a wrapper span: Chrome cannot run a transform animation on an svg on the compositor. */}
      <span key={flashKey} className={cn("inline-flex", shouldFlash && "alert-bell-icon-flash")}>
        <InboxTray className="h-4 w-4" strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
      </span>
      {shouldFlash ? <span key={`ripple-${flashKey}`} aria-hidden="true" data-alert-ripple className="alert-bell-ripple" /> : null}
      {/* The mock's badge (B16, B32): a 16px pill on an opaque fill with 10px semibold digits at -3px top and right. */}
      {badge ? (
        <span
          data-inbox-badge={badge.tone}
          className={cn(
            "absolute -right-[3px] -top-[3px] z-10 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-4 [corner-shape:round]",
            INBOX_BADGE_FILL[badge.tone],
          )}
        >
          {badge.text}
        </span>
      ) : null}
      {/* A status alert's dot: no number, at the opposite corner from the count, so both read at once. */}
      {statusAlert ? (
        <span
          data-inbox-status-alert=""
          aria-hidden="true"
          className="absolute -bottom-[1px] -right-[1px] z-10 h-2 w-2 rounded-full bg-destructive ring-2 ring-background [corner-shape:round]"
        />
      ) : null}
      {/* A finger gets about 44px (dev-skills/ui-responsive). */}
      <ShellTouchReach />
    </button>
  );
});

/**
 * The corner's Inbox icon, where the bell was. A press opens the Inbox panel (about 80% of the window); on a phone it
 * opens the corner's one sheet, which holds the Inbox above the corner's readouts, whose alerts show as the dot and
 * ring the icon (mobile shell, section 04); the badge is about Needs you only.
 */
export default function OperatorInbox({ status }: { status?: BellStatus } = {}) {
  const phone = useIsMobile();
  // Outside the layout's Inbox provider (a gallery, a test of the corner) the icon still draws, with no badge.
  const sources = useInboxSourcesOptional();
  // Outside a router (a gallery) there is no page to go back on.
  const routed = useInRouterContext();
  const alarms = phone ? (status?.alarms ?? 0) : 0;
  const badge = sources?.badge ?? null;
  const statusAlert = alarms > 0;
  const shouldFlash = Boolean(sources?.flash) || (alarms > 0 && Boolean(status?.animate));
  const flashKey = `${sources?.flashKey ?? 0}-${alarms > 0 ? (status?.attentionKey ?? "") : ""}`;
  const trigger = <TrayButton badge={badge} statusAlert={statusAlert} shouldFlash={shouldFlash} flashKey={flashKey} />;
  if (phone && sources) return <InboxPhoneSheet trigger={trigger} status={status} />;
  const tray = { badge, shouldFlash, flashKey };
  return routed ? <RoutedTray {...tray} /> : <TrayButton {...tray} onClick={() => openInbox()} />;
}

/** With an entry open on the Inbox page, the icon goes back to the page's list; anywhere else it opens the panel. */
function RoutedTray(props: { badge: InboxBadge | null; shouldFlash: boolean; flashKey: string }) {
  const toPageList = useInboxPageToList();
  return <TrayButton {...props} onClick={() => (toPageList ? toPageList() : openInbox())} />;
}
