import { ExternalLink, HelpCircle, LogOut, UserRound } from "lucide-react";
import { useTheme } from "next-themes";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { openHelp, useHelpUrl } from "@/hooks/use-help-url";
import { PLAYER_ONE_DASHBOARD_URL, useSignInMode } from "@/lib/sign-in-mode";
import { THEME_OPTIONS, themeChoice } from "@/lib/theme-choice";
import { cn } from "@/lib/utils";

/** Panel rows: 10px outer inset + 14px inner padding so icons start 24px from panel edge. */
const PANEL_ROW =
  "flex w-full min-w-0 items-center gap-2.5 rounded-[9px] px-3.5 text-left font-medium text-sidebar-foreground transition-colors duration-150 hover:bg-sidebar-accent";
const ICON = "h-4 w-4 shrink-0 text-muted-foreground";
const ICON_STROKE = 1.75;
/** A theme segment's reach under a finger: the 28px chip, 44px tall to press. */
const SEGMENT_TOUCH_REACH = "relative after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']";

export interface AccountPanelFootProps {
  /** True on a phone sheet: 44px rows and touch-expanded theme chips. */
  drawer: boolean;
  className?: string;
  onClose: () => void;
  onHelp?: () => void;
  onLogout: () => void | Promise<void>;
}

/**
 * His own panel's foot: Theme above its full-width switch, Player One account where people sign in with a Player One
 * account, Help, and Log out last under a divider in the muted tone. Choosing a theme keeps the panel open; everything
 * else closes it.
 */
export function AccountPanelFoot({ drawer, className, onClose, onHelp, onLogout }: AccountPanelFootProps) {
  const helpUrl = useHelpUrl();
  // An installation with its own passwords has no dashboard to go to.
  const signInMode = useSignInMode();
  const { theme, setTheme } = useTheme();
  const row = cn(PANEL_ROW, drawer ? "min-h-11 text-sm" : "h-9 text-[13px]");

  return (
    <div data-account-panel-foot className={cn("flex shrink-0 flex-col bg-sidebar pb-3 pt-2", className)}>
      <div className="px-4 pb-2.5">
        <span className="mb-1.5 block text-xs font-medium text-muted-foreground">Theme</span>
        <SegmentedFilter
          label="Theme"
          value={themeChoice(theme)}
          options={THEME_OPTIONS}
          onChange={setTheme}
          fill
          {...(drawer ? { itemClassName: SEGMENT_TOUCH_REACH } : {})}
        />
      </div>
      <div className={cn("flex flex-col px-2.5", !drawer && "gap-px")}>
        {signInMode === "platform" ? (
          <a
            href={PLAYER_ONE_DASHBOARD_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-sidebar-navigation-row=""
            onClick={onClose}
            className={row}
          >
            <UserRound className={ICON} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">Player One account</span>
            <span className="sr-only">(opens in a new tab)</span>
            <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={ICON_STROKE} aria-hidden="true" />
          </a>
        ) : null}
        <button
          type="button"
          data-sidebar-navigation-row=""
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
        <hr className="mx-1.5 my-1.5 border-0 border-t border-sidebar-border" />
        <button
          type="button"
          data-account-panel-logout
          data-sidebar-navigation-row=""
          className={cn(row, "text-muted-foreground hover:text-sidebar-foreground")}
          onClick={() => {
            onClose();
            void onLogout();
          }}
        >
          <LogOut className={ICON} strokeWidth={ICON_STROKE} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">Log out</span>
        </button>
      </div>
    </div>
  );
}
