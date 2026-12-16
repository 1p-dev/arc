import { forwardRef, type ButtonHTMLAttributes } from "react";
import { useInRouterContext } from "react-router-dom";
import { Inbox as InboxTray } from "lucide-react";
import { SEGMENT_ICON_STROKE, ShellTouchReach } from "@/components/shell/corner-segments";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { InboxPhoneSheet } from "@/components/inbox-unified/InboxSurfaces";
import { useInboxPageToList } from "@/components/inbox-unified/inbox-back";
import { openInbox } from "@/lib/inbox/inbox-open";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import type { BellStatus } from "@/mobile/BellSheet";

type TrayButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  count: number;
  shouldFlash: boolean;
  flashKey: string;
};

/**
 * The corner's Inbox icon: the floating row's 32px circle with the inbox tray, the same mark as the sidebar's Inbox
 * row. The badge counts what needs the operator (Needs you) and nothing else, in the alerts' red; with nothing
 * waiting there is no badge. A new arrival shakes the icon and rings the circle three times, then stops (B50).
 */
const TrayButton = forwardRef<HTMLButtonElement, TrayButtonProps>(function TrayButton(
  { count, shouldFlash, flashKey, className, ...props },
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
      aria-label={count > 0 ? `Inbox, ${count} need${count === 1 ? "s" : ""} you` : "Inbox"}
      title="Inbox"
      {...props}
    >
      {/* The shake moves a wrapper span: Chrome cannot run a transform animation on an svg on the compositor. */}
      <span key={flashKey} className={cn("inline-flex", shouldFlash && "alert-bell-icon-flash")}>
        <InboxTray className="h-4 w-4" strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
      </span>
      {shouldFlash ? <span key={`ripple-${flashKey}`} aria-hidden="true" data-alert-ripple className="alert-bell-ripple" /> : null}
      {/* The mock's badge (B16, B32): a 16px pill on an opaque fill with 10px semibold digits at -3px top and right. */}
      {count > 0 ? (
        <span className="absolute -right-[3px] -top-[3px] z-10 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-4 text-destructive-foreground [corner-shape:round]">
          {count > 9 ? "9+" : count}
        </span>
      ) : null}
      {/* A finger gets about 44px (dev-skills/ui-responsive). */}
      <ShellTouchReach />
    </button>
  );
});

/**
 * The corner's Inbox icon, where the bell was. A press opens the Inbox panel (about 80% of the window); on a phone it
 * opens the corner's one sheet, which holds the Inbox above the corner's readouts, whose alerts it still counts and
 * rings for (mobile shell, section 04).
 */
export default function OperatorInbox({ status }: { status?: BellStatus } = {}) {
  const phone = useIsMobile();
  // Outside the layout's Inbox provider (a gallery, a test of the corner) the icon still draws, with no count.
  const sources = useInboxSourcesOptional();
  // Outside a router (a gallery) there is no page to go back on.
  const routed = useInRouterContext();
  const alarms = phone ? (status?.alarms ?? 0) : 0;
  const count = (sources?.needsYouCount ?? 0) + alarms;
  const shouldFlash = Boolean(sources?.flash) || (alarms > 0 && Boolean(status?.animate));
  const flashKey = `${sources?.flashKey ?? 0}-${alarms > 0 ? (status?.attentionKey ?? "") : ""}`;
  const trigger = <TrayButton count={count} shouldFlash={shouldFlash} flashKey={flashKey} />;
  if (phone && sources) return <InboxPhoneSheet trigger={trigger} status={status} />;
  const tray = { count, shouldFlash, flashKey };
  return routed ? <RoutedTray {...tray} /> : <TrayButton {...tray} onClick={() => openInbox()} />;
}

/** With an entry open on the Inbox page, the icon goes back to the page's list; anywhere else it opens the panel. */
function RoutedTray(props: { count: number; shouldFlash: boolean; flashKey: string }) {
  const toPageList = useInboxPageToList();
  return <TrayButton {...props} onClick={() => (toPageList ? toPageList() : openInbox())} />;
}
