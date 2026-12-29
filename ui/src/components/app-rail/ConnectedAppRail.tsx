import { Suspense, useState, type ReactNode } from "react";
import { useFeatures } from "@/gateway/hooks";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { AppRail } from "./AppRail";
import { APPS_RAIL_UPDATE } from "./app-rail-api";
import type { AppRailListed } from "./app-rail-entries";
import { appRailEntryActions } from "./app-rail-entry-actions";
import type { AppRailChange } from "./app-rail-order";
import { appRailPlusItems } from "./app-rail-plus-items";
import { appRailEntryKey, type AppRailEntryId, type AppRailPresentation } from "./app-rail-types";
import { RailProjectList } from "./RailProjectList";
import { useAppRailOrder } from "./useAppRailOrder";
import { useRailGroups, type RailGroupsOptions } from "./useRailGroups";
import { useRailPress } from "./useRailPress";

const RailNewPage = lazyWithRetry(() => import("./RailNewPage"));

export interface ConnectedAppRailProps extends Omit<RailGroupsOptions, "saved" | "legacyRuntime" | "chatsTo"> {
  presentation: AppRailPresentation;
  /** Whether the person's pages (`pages`, `ownPages`) have been read. */
  pagesRead: boolean;
  /** The agent the chat list is set to, or null for main and for every agent. */
  scopedAgentId: string | null;
  /** The person's card: an `AppRailTile` inside whatever it opens. */
  card: ReactNode;
  /** The drawer's list beside the rail. Which entry's pages that is, `appRailListedEntry` says. */
  listed: AppRailListed;
  onListed: (listed: AppRailListed) => void;
  onEditPage: (pageId: string) => void;
  /** Asks first. `entryElement` is where the focus goes back to. */
  onDeletePage: (pageId: string, entryElement: HTMLElement | null) => void;
  /** Asks first. */
  onEmptyTrash: () => void;
  /** After a press that leaves for a page: closes the drawer or the list that floats, and never pins it. */
  onNavigate: () => void;
}

/** The entry's own link or button on the rail, for handing the focus back to it. */
function entryElement(presentation: AppRailPresentation, id: AppRailEntryId): HTMLElement | null {
  const places = document.querySelectorAll<HTMLElement>(`[data-app-rail="${presentation}"] [data-app-rail-entry]`);
  const place = [...places].find((candidate) => candidate.dataset.appRailEntry === appRailEntryKey(id));
  return place?.querySelector<HTMLElement>("a, button") ?? null;
}

/**
 * The app rail in the app: its entries, counts and saved order from the app's own state, and what a press does. What
 * the page frame already holds (the menu's tree, the person's pages, the Trash, the card and the questions asked before
 * something is deleted) is handed in, so nothing is read twice.
 */
export function ConnectedAppRail({
  presentation,
  pagesRead,
  scopedAgentId,
  card,
  listed,
  onListed,
  onEditPage,
  onDeletePage,
  onEmptyTrash,
  onNavigate,
  ...held
}: ConnectedAppRailProps) {
  const { saved, savedRead, order, change } = useAppRailOrder();
  const features = useFeatures();
  const keepsOrder = features?.methods.includes(APPS_RAIL_UPDATE) === true;
  const legacyRuntime = features !== null && !keepsOrder;
  const { press, switchProject, openPage, chatsTo, preferProject } = useRailPress({ presentation, scopedAgentId, onListed, onNavigate });
  const { groups: builtIn, offers, groupsRead } = useRailGroups({ ...held, saved, legacyRuntime, chatsTo });
  const [newPage, setNewPage] = useState<"unasked" | "open" | "closed">("unasked");
  const groups = legacyRuntime ? builtIn : order(builtIn);
  const save = keepsOrder ? (next: AppRailChange) => void change(next) : null;

  return (
    <>
      <AppRail
        groups={groups}
        loaded={savedRead && pagesRead && groupsRead}
        presentation={presentation}
        listed={presentation === "drawer" && listed ? listed : undefined}
        preferProject={preferProject}
        onPress={press}
        onOpenPage={openPage}
        actionsFor={(entry) =>
          appRailEntryActions(entry, groups, {
            change: save,
            editPage: onEditPage,
            deletePage: (id) => onDeletePage(id, entryElement(presentation, entry)),
            emptyTrash: onEmptyTrash,
          })}
        switcher={(close) => <RailProjectList onSwitch={switchProject} onClose={close} />}
        onMove={save ?? undefined}
        plusItems={appRailPlusItems(offers, { change: save, newPage: () => setNewPage("open") })}
        card={card}
      />
      {newPage === "unasked" ? null : (
        <Suspense fallback={null}>
          <RailNewPage open={newPage === "open"} onOpenChange={(open) => setNewPage(open ? "open" : "closed")} />
        </Suspense>
      )}
    </>
  );
}
