import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Download, Maximize2, Minimize2, MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useGateway } from "@/gateway/hooks";
import {
  ARC_LIVE_TABS,
  appPanelQuery,
  loadArcAppPanelView,
  saveArcAppPanelView,
  type AppPanelView,
} from "@/lib/app-panel-view";
import { requestPanelsReveal } from "@/lib/panels-reveal";
import { appAddress } from "@/lib/app-routes";
import { promptInstall, useInstallOffer } from "@/lib/install-prompt";
import { CORNER_POPUP_PLACEMENT } from "@/components/shell/corner-segments";
import {
  APP_PLACE_LABEL,
  appPageAt,
  chatPath,
  currentPlace,
  goInMainWindow,
  openAppWindow,
  type AppPlaceMove,
} from "./app-place-moves";
import type { AppShownPlace } from "./useAppSession";

const WHOLE = "whole";

/**
 * Every row's mark (a radio's dot, an item's icon) stands in one left column, so every label starts at the same edge
 * (A-1126-02): the radio items' indicator column (`pl-8`, a 14px box at `left-2`), which the other rows take by `inset`.
 */
const ROW_MARK = "absolute left-2 flex h-3.5 w-3.5 items-center justify-center";

export type AppPlaceMenuProps = {
  name: string;
  title: string;
  place: AppShownPlace;
  /** The chat the app is shown beside or for, if any: "Beside the chat" needs one. */
  chat: string | null;
  /** The view the app says it shows now, read when a move happens. */
  view: () => string;
  /** Closes this place once the app has moved out of it (a tab closes itself); a page or a window has its own way. */
  onLeave?: () => void;
  fullScreen: { on: boolean; toggle: () => void };
  /** A project's app (A-1126-04): the project whose app it is; its moves keep it that project's. */
  appProjectId?: string | null;
  /**
   * In the preview pane only (A-1126-02; Frank, 26 Nov 2026, 00:09: "shuldnt be viisble unless im using it in a pane";
   * "using it seems to have no effect on the pane i'm in"): how the open tab shows the app now, and what turns the open
   * tab to another way. Without it the menu has no "In the preview pane".
   */
  pane?: { current: AppPanelView; show: (view: AppPanelView, appTitle: string) => void };
  /**
   * Where the menu's button sits: in the app's bar (the default), or in the status corner beside the bell, on an app's
   * page (`AppView`'s `menuInCorner`), where it is one of the corner's round controls.
   */
  look?: "bar" | "corner";
};

/** The corner's round controls (NotesButton, the bell): the floating row's surface, 32px. */
const CORNER_TRIGGER =
  "shell-float group flex w-8 items-center justify-center text-foreground transition-all hover:bg-accent data-[state=open]:bg-accent";

/**
 * The app menu (A-1123-01; Frank, 25 Nov 2026, 15:00-15:01: "an icon that they all have that has a dropdown ... it
 * needs to be somewhere outside of the main pages stuff, so apps dont need to be designed for it"). Arc draws it in the
 * bar of every app's frame (`AppView`), never the app, so it is the same in the pane, on the page and in a window, and
 * no app can draw one that looks like it. It moves the app between its places (`app-place-moves.ts`), turns full
 * screen on and off, and, for Live arc, sets how it sits in the preview pane (`lib/app-panel-view.ts`).
 */
export function AppPlaceMenu({ name, title, place, chat, view, onLeave, fullScreen, look = "bar", pane, appProjectId }: AppPlaceMenuProps) {
  const address = appAddress(name, appProjectId);
  const navigate = useNavigate();
  const gateway = useGateway();
  const here = currentPlace(place);
  // Install (A-1124-17): in the app's own window, which names the app's manifest, and only while the browser offers it
  // (Chrome, Edge, Brave; never once installed). Anywhere else, nothing: no item, no hint.
  const installOffered = useInstallOffer();
  const canInstall = place === "window" && installOffered;
  const [paneView, setPaneView] = useState<AppPanelView | null>(null);
  // Live arc's tabs, in the pane where it is open: elsewhere there is no open tab for the choice to act on.
  // Only Arc's own Live arc: a project's app of the same name is another app (A-1126-04).
  const hasTabs = name === "arc-live" && !appProjectId && place === "panel" && pane !== undefined;
  // Full screen hides the bar: the menu must not hand focus back to its button there, or the bar shows a ring.
  const toggledFullScreen = useRef(false);

  // Read only when the menu opens: a page with an app on it asks nothing more of the instance until then.
  const onOpenChange = (open: boolean) => {
    if (!open || !hasTabs || paneView) return;
    void loadArcAppPanelView(gateway ?? null, name).then(setPaneView);
  };

  /** Opens the app's tab beside `chat`, the way the person chose it sits there, and brings the tabs forward. */
  const openBeside = async (sessionKey: string): Promise<boolean> => {
    if (!gateway) return false;
    const query = appPanelQuery(await loadArcAppPanelView(gateway, name));
    try {
      const res = await gateway.request("panels.open", {
        sessionKey,
        kind: "app",
        title,
        source: { appName: name, ...(appProjectId ? { projectId: appProjectId } : {}), ...(query ? { query } : {}) },
      });
      if (!res.ok || !(res.payload as { ok?: boolean } | undefined)?.ok) return false;
    } catch {
      return false;
    }
    requestPanelsReveal(sessionKey);
    return true;
  };

  const moveTo = async (to: AppPlaceMove) => {
    if (to === here) return;
    const shown = view();
    if (to === "window") {
      if (openAppWindow(address, shown, chat)) onLeave?.();
      return;
    }
    if (to === "page") {
      const path = appPageAt(address, shown);
      if (!path) return;
      onLeave?.();
      goInMainWindow(path, place, navigate);
      return;
    }
    if (!chat || !(await openBeside(chat))) return;
    onLeave?.();
    goInMainWindow(chatPath(chat), place, navigate);
  };

  // Saved as the way the pane opens the app from now on, and shown in the open pane at once.
  const choosePane = (value: string) => {
    const next: AppPanelView = value === WHOLE ? { panel: "whole" } : { panel: "tab", tab: value };
    setPaneView(next);
    if (gateway) void saveArcAppPanelView(gateway, name, next);
    pane?.show(next, title);
  };
  const paneShown = pane?.current ?? paneView;

  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        {look === "corner" ? (
          <button type="button" className={CORNER_TRIGGER} aria-label={`${title}: app menu`} title={`${title}: app menu`} data-app-menu={name}>
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : (
          <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0" aria-label={`${title}: app menu`} data-app-menu={name}>
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        {...(look === "corner" ? CORNER_POPUP_PLACEMENT : { align: "end" as const })}
        className="w-56"
        onCloseAutoFocus={(event) => {
          if (!toggledFullScreen.current) return;
          toggledFullScreen.current = false;
          event.preventDefault();
        }}
      >
        <DropdownMenuLabel inset className="text-xs font-normal text-muted-foreground">
          Show {title}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup value={here} onValueChange={(value) => void moveTo(value as AppPlaceMove)}>
          {(Object.keys(APP_PLACE_LABEL) as AppPlaceMove[]).map((to) => (
            <DropdownMenuRadioItem key={to} value={to} disabled={to === "panel" && !chat} data-app-place-move={to}>
              {APP_PLACE_LABEL[to]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            toggledFullScreen.current = true;
            fullScreen.toggle();
          }}
          inset
          data-app-full-screen
        >
          <span className={ROW_MARK}>
            {fullScreen.on ? <Minimize2 className="h-4 w-4" aria-hidden="true" /> : <Maximize2 className="h-4 w-4" aria-hidden="true" />}
          </span>
          {fullScreen.on ? "Leave full screen" : "Full screen"}
        </DropdownMenuItem>
        {canInstall ? (
          <DropdownMenuItem onSelect={() => void promptInstall()} inset data-app-install>
            <span className={ROW_MARK}>
              <Download className="h-4 w-4" aria-hidden="true" />
            </span>
            Install as an app
          </DropdownMenuItem>
        ) : null}
        {hasTabs ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger inset data-app-pane-view>
              In the preview pane
            </DropdownMenuSubTrigger>
            {/* Beside its row, its first item level with it (the content's 6px padding), on whichever side has room, clear of
                the menu: the row sits 6px inside it, so 8px puts a 2px gap between the two. */}
            <DropdownMenuSubContent className="w-48" sideOffset={8} alignOffset={-6} avoidCollisions>
              <DropdownMenuRadioGroup value={paneShown?.panel === "tab" ? paneShown.tab : WHOLE} onValueChange={choosePane}>
                <DropdownMenuRadioItem value={WHOLE}>Whole app</DropdownMenuRadioItem>
                {ARC_LIVE_TABS.map((tab) => (
                  <DropdownMenuRadioItem key={tab.id} value={tab.id}>
                    {tab.label} alone
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
