import { Suspense, useRef, useState, type ReactNode, type Ref } from "react";
import { supportsChatInitials } from "@/components/sidebar/recent-chats/chat-picture";
import { useFeatures } from "@/gateway/hooks";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { AppRail } from "./AppRail";
import { AppRailLogo } from "./AppRailLogo";
import { APPS_RAIL_UPDATE } from "./app-rail-api";
import { appRailEntryActions } from "./app-rail-entry-actions";
import type { AppRailChange } from "./app-rail-order";
import { appRailPlusItems } from "./app-rail-plus-items";
import { appRailEntryKey, type AppRailEntryId, type AppRailPresentation } from "./app-rail-types";
import { useAppRailOrder } from "./useAppRailOrder";
import { useRailGroups, type RailGroupsOptions } from "./useRailGroups";
import { useRailPress } from "./useRailPress";

const RailNewPage = lazyWithRetry(() => import("./RailNewPage"));
const RailProjectPictureDialog = lazyWithRetry(() => import("./RailProjectPictureDialog"));
const AVATAR_INITIALS_CAPABILITY = "avatar.initials";

export interface ConnectedAppRailProps extends Omit<RailGroupsOptions, "saved" | "legacyRuntime" | "chatsTo"> {
  presentation: AppRailPresentation;
  /** Whether the person's pages (`pages`, `ownPages`) have been read. */
  pagesRead: boolean;
  /** The agent the chat list is set to, or null for main and for every agent. */
  scopedAgentId: string | null;
  /** The person's card: an `AppRailTile` inside whatever it opens. */
  card: ReactNode;
  /** Id of the panel or sheet currently open ("projects", "settings", "account"). */
  activePanel?: string | null;
  /** Ref attached to the fixed project entry button. */
  projectTriggerRef?: Ref<HTMLElement>;
  /** Opens or closes the Projects list/panel. */
  onProjectPress?: () => void;
  /** Ref attached to the fixed Settings cog button. */
  settingsTriggerRef?: Ref<HTMLElement>;
  /** Opens or closes the Settings panel/sheet. */
  onSettingsPress?: () => void;
  /** Drawer: closes the inline Projects list so the chat list shows beside the rail. */
  onShowChats?: () => void;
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
  activePanel = null,
  projectTriggerRef,
  onProjectPress,
  settingsTriggerRef,
  onSettingsPress,
  onShowChats,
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
  const canEditProjectPicture =
    features?.capabilities?.includes(AVATAR_INITIALS_CAPABILITY) === true
    && features?.methods.includes("project.avatar.set") === true;
  const canEditChatPicture = supportsChatInitials(features);
  const { press, chatsTo } = useRailPress({ presentation, scopedAgentId, onShowChats, onNavigate });
  const { groups: builtIn, projectEntry, projectPending, offers, groupsRead } = useRailGroups({ ...held, saved, legacyRuntime, chatsTo });
  const [newPage, setNewPage] = useState<"unasked" | "open" | "closed">("unasked");
  const [editing, setEditing] = useState<{ kind: "project" | "chat"; ref: string; open: boolean } | null>(null);
  const lastEditedRef = useRef<{ kind: "project" | "chat"; ref: string } | null>(null);
  const groups = legacyRuntime ? builtIn : order(builtIn);
  const save = keepsOrder ? (next: AppRailChange) => void change(next) : null;

  return (
    <>
      <AppRail
        groups={groups}
        loaded={savedRead && pagesRead && groupsRead}
        presentation={presentation}
        logo={<AppRailLogo />}
        project={projectEntry}
        projectPending={projectPending}
        projectOpen={activePanel === "projects"}
        projectRef={projectTriggerRef}
        onProjectPress={onProjectPress}
        activePanel={activePanel}
        settingsOpen={activePanel === "settings"}
        settingsRef={settingsTriggerRef}
        onSettingsPress={onSettingsPress}
        onPress={press}
        actionsFor={(entry) =>
          appRailEntryActions(entry, groups, {
            change: save,
            editPicture:
              (entry.kind === "project" && canEditProjectPicture) || (entry.kind === "chat" && canEditChatPicture)
                ? (target) => {
                    if (target.kind === "project" || target.kind === "chat") {
                      lastEditedRef.current = { kind: target.kind, ref: target.ref };
                      setEditing({ kind: target.kind, ref: target.ref, open: true });
                    }
                  }
                : null,
            editPage: onEditPage,
            deletePage: (id) => onDeletePage(id, entryElement(presentation, entry)),
            emptyTrash: onEmptyTrash,
          })}
        onMove={save ?? undefined}
        plusItems={appRailPlusItems(offers, { change: save, newPage: () => setNewPage("open") })}
        card={card}
      />
      {newPage === "unasked" ? null : (
        <Suspense fallback={null}>
          <RailNewPage open={newPage === "open"} onOpenChange={(open) => setNewPage(open ? "open" : "closed")} />
        </Suspense>
      )}
      {editing === null ? null : (
        <Suspense fallback={null}>
          <RailProjectPictureDialog
            projectId={editing.kind === "project" ? editing.ref : null}
            chatKey={editing.kind === "chat" ? editing.ref : null}
            open={editing.open}
            onClose={() => setEditing((prev) => (prev ? { ...prev, open: false } : null))}
            returnFocusTo={() => (lastEditedRef.current ? entryElement(presentation, lastEditedRef.current) : null)}
          />
        </Suspense>
      )}
    </>
  );
}
