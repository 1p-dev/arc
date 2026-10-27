/**
 * A file tab's sharing (lanes/ui-chat.md "File tabs"): the Sharing submenu for
 * its More menu, Send changes, the Sends button and "Shared by <installation>"
 * on its band, and the dialogs they open. Only beside a chat, for a file tab
 * and for the file open in a Files tab; the shown file is matched to a share's
 * document by this instance's own copy, by exact equality, never by filename.
 * The Sharing submenu is offered only while the tab's id resolves to the file
 * on screen (`shareableTabFile`), since the tab id is what the runtime resolves:
 * a file tab showing its own file, a Files tab showing the file it has open.
 */

import { Share } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { PanelTab } from "@/components/panels/types";
import type { RowAction } from "@/components/RowActionsMenu";
import { updateShare } from "@/gateway/sharesApi";
import { shareFilenameOf } from "@/lib/sharing-vocabulary";
import { FileTabBandControls } from "./FileTabBandControls";
import { FileSharingMenu } from "./FileSharingMenu";
import { documentOfFile, shareableTabFile } from "./file-tab-match";
import { SendChangesDialog } from "./SendChangesDialog";
import { ShareDialog } from "./ShareDialog";
import { ShareSendsList } from "./ShareSendsList";
import { isShareLive } from "./share-types";
import { useChatShares } from "./useChatShares";
import { useShareAction } from "./useShareAction";

export type FileTabSharing = {
  /** For `FilePreviewPane`'s `sharing` prop. */
  pane: { menuItem?: RowAction; onSendChanges?: () => void };
  /** The band's Sends button and Shared by line, and the dialogs. */
  surface: ReactNode;
};

export function useFileTabSharing(sessionKey: string | undefined, tab: PanelTab, shownPath: string | undefined): FileTabSharing | null {
  const fileTab = (tab.kind === "file" || tab.kind === "folder") && !!sessionKey && !!tab.source.workspaceId && !!shownPath;
  const chat = useChatShares(fileTab ? sessionKey : null);
  const action = useShareAction(sessionKey, { toastFailures: true });
  const [dialog, setDialog] = useState<"new" | "send" | "sends" | null>(null);
  if (!fileTab || !sessionKey || !tab.source.workspaceId || !shownPath) return null;

  const file = { workspaceId: tab.source.workspaceId, path: shownPath };
  const filename = shareFilenameOf(shownPath);
  const match = chat.documentFor(file.workspaceId, file.path);
  const owned = chat.shares.filter((share) => share.role === "owner" && isShareLive(share) && share.state === "active");
  const ownFile = shownPath === shareableTabFile(tab)?.path;
  const sendable = match && match.share.state === "active" && match.document.state === "on" ? match : null;

  const menuItem: RowAction | undefined = ownFile
    ? {
        key: "sharing",
        label: "Sharing",
        icon: Share,
        submenu: (closeMenu) => (
          <FileSharingMenu
            shares={owned}
            file={file}
            filename={filename}
            busy={action.busy}
            closeMenu={closeMenu}
            onToggle={(share, on) => {
              const doc = documentOfFile(share, file);
              void action.run((gw) =>
                doc
                  ? updateShare(gw, share.shareId, { documents: [{ filename: doc.filename, state: on ? "on" : "off" }] })
                  : updateShare(gw, share.shareId, { addTabs: [{ tabId: tab.id }] }),
              );
            }}
            onOff={() => {
              for (const share of owned) {
                const doc = documentOfFile(share, file);
                if (doc?.state === "on") {
                  void action.run((gw) => updateShare(gw, share.shareId, { documents: [{ filename: doc.filename, state: "off" }] }));
                }
              }
            }}
            onNewShare={() => setDialog("new")}
          />
        ),
      }
    : undefined;

  const surface = (
    <>
      {match ? (
        <FileTabBandControls
          sharedBy={match.share.role === "member" ? (match.share.ownerInstallation ?? match.share.ownerHost) : null}
          onSends={() => setDialog("sends")}
        />
      ) : null}
      {dialog === "new" ? (
        <ShareDialog sessionKey={sessionKey} open onOpenChange={(open) => !open && setDialog(null)} stagedTabIds={[tab.id]} />
      ) : null}
      {sendable ? (
        <SendChangesDialog
          sessionKey={sessionKey}
          share={sendable.share}
          filename={sendable.document.filename}
          open={dialog === "send"}
          onOpenChange={(open) => setDialog(open ? "send" : null)}
        />
      ) : null}
      {match ? (
        <ShareSendsList
          sessionKey={sessionKey}
          share={match.share}
          filename={match.document.filename}
          open={dialog === "sends"}
          onOpenChange={(open) => setDialog(open ? "sends" : null)}
          onSendChanges={() => setDialog(sendable ? "send" : null)}
        />
      ) : null}
    </>
  );

  return {
    pane: { ...(menuItem ? { menuItem } : {}), ...(sendable ? { onSendChanges: () => setDialog("send") } : {}) },
    surface,
  };
}
