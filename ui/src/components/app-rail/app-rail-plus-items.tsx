import { AppWindow, Bot, FilePlus2, FolderKanban, MessageSquare } from "lucide-react";
import type { RowAction } from "@/components/RowActionsMenu";
import type { AppRailOffer, AppRailOffers } from "./app-rail-offers";
import type { AppRailChange } from "./app-rail-order";
import { offersNamed } from "./app-rail-picker-rows";
import type { AppRailEntryId } from "./app-rail-types";
import { AppRailPicker } from "./AppRailPicker";

export interface AppRailPlusHandlers {
  /** Null on a runtime that keeps no order: nothing can be added then. */
  change: ((change: AppRailChange) => void) | null;
  newPage: () => void;
}

/** What the plus's menu holds. A row that would open an empty list is left out. */
export function appRailPlusItems(offers: AppRailOffers, on: AppRailPlusHandlers): RowAction[] {
  const newPage: RowAction = { key: "new-page", label: "New page", icon: FilePlus2, onSelect: on.newPage };
  const { change } = on;
  if (!change) return [newPage];
  const add = ({ kind, ref }: AppRailEntryId) => change({ op: "add", entry: { kind, ref } });

  const list = (key: string, label: string, icon: RowAction["icon"], what: string, choices: AppRailOffer[]): RowAction[] =>
    choices.length === 0
      ? []
      : [{
          key,
          label,
          icon,
          // As the app's other searchable lists that open from a menu's row.
          submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
          submenuArrow: true,
          submenu: (closeMenu) => (
            <AppRailPicker
              what={what}
              find={offersNamed(choices)}
              onPick={(offer) => {
                closeMenu();
                add(offer);
              }}
            />
          ),
        }];

  const { chat } = offers;
  const adding: RowAction[] = [
    ...list("add-project", "Add a project", FolderKanban, "projects", offers.projects),
    ...list("add-page", "Add a page", AppWindow, "pages", offers.pages),
    ...list("add-agent", "Add an agent", Bot, "agents", offers.agents),
    ...(chat ? [{ key: "add-chat", label: "Add this chat", icon: MessageSquare, onSelect: () => add(chat) }] : []),
  ];
  return [...adding, { ...newPage, separatorBefore: adding.length > 0 }];
}
