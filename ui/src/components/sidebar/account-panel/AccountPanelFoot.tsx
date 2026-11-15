import type { CSSProperties } from "react";
import { ExternalLink, HelpCircle, LayoutDashboard, LogOut, SunMoon } from "lucide-react";
import { useTheme } from "next-themes";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { openHelp, useHelpUrl } from "@/hooks/use-help-url";
import { PLAYER_ONE_DASHBOARD_URL, useSignInMode } from "@/lib/sign-in-mode";
import { THEME_OPTIONS, themeChoice } from "@/lib/theme-choice";
import { cn } from "@/lib/utils";

const ROW =
  "flex w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-sm transition-colors duration-150 hover:bg-muted";
const ICON = "h-4 w-4 shrink-0 text-muted-foreground";
const ICON_STROKE = 1.75;
/** A theme segment's reach under a finger: the 28px chip, 44px tall to press. */
const SEGMENT_TOUCH_REACH = "relative after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']";

export interface AccountPanelFootProps {
  drawer: boolean;
  /** The panel's side padding, and on a phone its bottom safe area. */
  className?: string;
  style?: CSSProperties;
  onClose: () => void;
  onHelp?: () => void;
  onLogout: () => void | Promise<void>;
}

/**
 * The account panel's foot: the theme for this browser (the same choice as Admin > User), the Player One dashboard
 * where people sign in with a Player One account, Help, and Log out, last, under a divider and in the muted tone
 * (its red read at about 1.3:1 in dark, where --destructive is a deep red meant as a fill). Choosing a theme keeps
 * the panel open, so the change is seen; everything else closes it.
 */
export function AccountPanelFoot({ drawer, className, style, onClose, onHelp, onLogout }: AccountPanelFootProps) {
  const helpUrl = useHelpUrl();
  // An installation with its own passwords has no dashboard to go to.
  const signInMode = useSignInMode();
  const { theme, setTheme } = useTheme();
  const row = cn(ROW, drawer ? "min-h-11" : "min-h-9");
  return (
    <div data-account-panel-foot className={cn("flex shrink-0 flex-col gap-0.5 pt-1", className)} style={style}>
      <div className={cn("flex items-center gap-2.5 px-2.5", drawer ? "min-h-11" : "min-h-9")}>
        <SunMoon className={ICON} strokeWidth={ICON_STROKE} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-sm">Theme</span>
        <SegmentedFilter
          label="Theme"
          value={themeChoice(theme)}
          options={THEME_OPTIONS}
          onChange={setTheme}
          {...(drawer ? { itemClassName: SEGMENT_TOUCH_REACH } : {})}
        />
      </div>
      {signInMode === "platform" ? (
        <a href={PLAYER_ONE_DASHBOARD_URL} target="_blank" rel="noopener noreferrer" onClick={onClose} className={row}>
          <LayoutDashboard className={ICON} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">Dashboard</span>
          <span className="sr-only">(opens in a new tab)</span>
          <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={ICON_STROKE} aria-hidden="true" />
        </a>
      ) : null}
      <button
        type="button"
        className={row}
        onClick={() => {
          onClose();
          openHelp(helpUrl);
          onHelp?.();
        }}
      >
        <HelpCircle className={ICON} strokeWidth={ICON_STROKE} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">Help</span>
      </button>
      <hr className="mx-2.5 my-1 border-0 border-t border-border" />
      <button
        type="button"
        data-account-panel-logout
        className={cn(row, "text-muted-foreground hover:text-foreground")}
        onClick={() => {
          onClose();
          void onLogout();
        }}
      >
        <LogOut className={ICON} strokeWidth={ICON_STROKE} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">Log out</span>
      </button>
    </div>
  );
}
