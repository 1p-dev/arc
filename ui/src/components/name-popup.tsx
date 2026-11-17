import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FocusEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from "react";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * How long the pointer rests on a member or a node before its name popup opens. The agent strip over the composer,
 * whose pattern this is, waits 300ms.
 */
export const NAME_POPUP_DELAY_MS = 200;

type Shown = { id: string | null; set: Dispatch<SetStateAction<string | null>> };
const ShownContext = createContext<Shown | null>(null);

/**
 * The popups of a group of tiles (the team view's members, the org chart's nodes): one open at a time, opened by a
 * short rest, a keyboard focus or, where the tile has no action of its own, a press, and closed by any press
 * elsewhere, a pan or a scroll. `disableHoverableContent`: the popups are read only, and a hoverable one's grace
 * area would cover its neighbours (dev-skills/ui-design).
 */
export function NamePopupGroup({ children }: { children: ReactNode }) {
  const [id, set] = useState<string | null>(null);
  const shown = useMemo<Shown>(() => ({ id, set }), [id]);
  return (
    <TooltipProvider delayDuration={NAME_POPUP_DELAY_MS} disableHoverableContent>
      <ShownContext.Provider value={shown}>{children}</ShownContext.Provider>
    </TooltipProvider>
  );
}

/**
 * Radix opens a popup on focus as well as on hover. Focus put back after a press (a sheet's Cancel) is not the
 * keyboard reaching the tile, and a popup then would open just after a click: only focus the browser shows as the
 * keyboard's opens one.
 */
export function keyboardFocusOnly(event: FocusEvent<HTMLElement>): void {
  let keyboard = true;
  try {
    keyboard = event.currentTarget.matches(":focus-visible");
  } catch {
    // An engine without the selector: open, as Radix would.
  }
  if (!keyboard) event.preventDefault();
}

/**
 * A tile's popup. `children` is the tile's button, which this makes the popup's trigger. With `onPress` a press is
 * the tile's action (it closes the popup and runs it); without, the tile is read only and a press shows the popup,
 * or hides it when it is already shown, which is the only way to reach it on a touch screen.
 */
export function NamePopup({
  id,
  content,
  onPress,
  children,
}: {
  /** Which tile this is, among the group's. */
  id: string;
  content: ReactNode;
  onPress?: () => void;
  children: ReactElement;
}) {
  const shown = useContext(ShownContext);
  const shownOnPress = useRef(false);
  if (!shown) throw new Error("NamePopup needs a NamePopupGroup around it.");
  const open = shown.id === id;
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => shown.set((current) => (next ? id : current === id ? null : current))}
    >
      <TooltipTrigger
        asChild
        onFocus={keyboardFocusOnly}
        // Radix closes a popup on the press that starts a click, so whether it was shown is read first.
        onPointerDown={() => {
          shownOnPress.current = open;
        }}
        onClick={(event: MouseEvent<HTMLElement>) => {
          if (onPress) {
            shown.set(null);
            onPress();
            return;
          }
          // A click from the keyboard has no press before it: the state it is in now is the one it toggles.
          const wasShown = event.detail === 0 ? open : shownOnPress.current;
          shown.set(wasShown ? null : id);
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="top" arrow className="max-w-60 px-3 py-2" data-name-popup={id}>
        {content}
      </TooltipContent>
    </Tooltip>
  );
}

/** The popup's words: the whole name, which a tile cuts short, and under it what it is (a title and a role, say). */
export function NamePopupText({ name, detail, warning = false }: { name: string; detail?: string; warning?: boolean }) {
  return (
    <>
      <p className="break-words text-sm font-medium text-foreground">{name}</p>
      {detail ? (
        <p className={cn("text-xs", warning ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground")}>{detail}</p>
      ) : null}
    </>
  );
}
