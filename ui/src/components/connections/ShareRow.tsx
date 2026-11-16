import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  BookOpen,
  Copy,
  ExternalLink,
  FileText,
  Link2,
  MessageSquare,
  MessageSquarePlus,
  MoreHorizontal,
  Radio,
  RefreshCw,
  RotateCw,
  Snowflake,
  Trash2,
} from "lucide-react";

import { RowActionsDropdown, type RowAction as MenuAction } from "@/components/RowActionsMenu";
import { RowAction } from "@/components/connections/RowAction";
import { SharingKindIcon, SharingStateBadge } from "@/components/connections/ConnectionsSection";
import type { ShareView } from "@/components/sharing/share-types";
import { Button } from "@/components/ui/button";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { cn } from "@/lib/utils";

import { isOwnedShareLive, shareRowChip, shareRowMetaParts } from "./share-row-words";
import {
  SHARE_ROW_ACTIONS_CLASS,
  SHARE_ROW_CLASS,
  SHARE_ROW_GRID_CLASS,
  SHARE_ROW_STOP_CLASS,
  SHARING_ACTION_CLASS,
} from "./sharing-page-classes";
import { useShareChatPath } from "./useShareChatPath";

const KIND_ICON = { readonly: BookOpen, files: FileText, chat: MessageSquarePlus, agent: Link2 } as const;

/** What a row can do. A handler that is absent is a control that is not drawn. */
export type ShareRowHandlers = {
  /** Open the shared copy itself (a read-only copy opens at its reader's address, in a new tab). */
  onOpenCopy?: () => void;
  onCopyLink: () => void;
  onRotate: () => void;
  onUpdate?: () => void;
  /** Live (true) or frozen as a copy (false). */
  onFollow?: (live: boolean) => void;
  /** Stop sharing: asks first, in the words of the share's kind. */
  onStop: () => void;
};

/**
 * One share, as one tidy row: the kind's icon (or the agent's own face), the
 * share's name with at most one chip (Live or Copy for a read-only copy;
 * nothing for a share that simply stands), one meta line saying what it is,
 * who shared it, when and how it is used, and on the right Open and Copy link,
 * a "more" menu for the rest (new link, Update copy, Live or Copy) and the
 * small red Stop sharing, which stays in sight because it was once too hard to
 * find (Frank, 2026-11-16).
 *
 * The link is never on the row: Copy link asks for it again. A share that has
 * ended or run out is drawn quietly with Open chat only.
 */
export function ShareRow({
  share,
  now,
  busy,
  face,
  handlers,
}: {
  share: ShareView;
  now: number;
  busy: boolean;
  /** The agent's own picture, for a public link; the kind's icon otherwise. */
  face?: ReactNode;
  handlers: ShareRowHandlers;
}) {
  const live = isOwnedShareLive(share);
  // A used-up invite admits nobody more, and a new link keeps its uses: only stopping is left.
  const usable = live && share.chat?.state !== "used_up";
  const following = share.readonlyCopy?.live === true;
  const chip = shareRowChip(share, live);
  const name = share.name || (share.kind === "readonly" ? "Read-only copy" : "Shared");
  const documents = share.documents.filter((doc) => doc.state !== "dropped");
  // The strike-through says "turned off" on a share that stands; on an ended one the heading says it all.
  const struck = (doc: (typeof documents)[number]) => live && doc.state === "off";
  const metaParts = shareRowMetaParts(share, now, live);
  const chatPath = share.sessionKey ? chatPathForSessionKey(share.sessionKey) : null;
  // The title opens the chat the share comes from, once that chat is known to be there.
  const titleChatPath = useShareChatPath(share.sessionKey);

  // A read-only copy is opened at its own address, and its title opens the chat it was
  // taken from; any other share opens its chat with Open as well as with the title.
  const open =
    live && share.kind === "readonly" && share.hasLink && handlers.onOpenCopy ? (
      <RowAction icon={ExternalLink} disabled={busy} onClick={handlers.onOpenCopy}>
        Open copy
      </RowAction>
    ) : chatPath ? (
      <RowAction asChild>
        <Link to={chatPath}>
          <MessageSquare aria-hidden="true" />
          Open
        </Link>
      </RowAction>
    ) : null;

  const more: MenuAction[] = [];
  if (usable && share.kind === "readonly" && handlers.onUpdate) {
    more.push({ key: "update", label: "Update copy", icon: RefreshCw, onSelect: handlers.onUpdate });
  }
  if (usable && share.kind === "readonly" && handlers.onFollow) {
    const onFollow = handlers.onFollow;
    more.push({
      key: "follow",
      label: following ? "Freeze as a copy" : "Make it Live",
      icon: following ? Snowflake : Radio,
      onSelect: () => onFollow(!following),
    });
  }
  if (usable) {
    more.push({ key: "rotate", label: share.kind === "agent" ? "New address" : "New link", icon: RotateCw, onSelect: handlers.onRotate });
  }

  return (
    <li className={SHARE_ROW_CLASS} data-share-row={share.shareId} data-share-kind={share.kind}>
      <div className={SHARE_ROW_GRID_CLASS}>
        {face ?? <SharingKindIcon icon={KIND_ICON[share.kind]} />}
        <div className="min-w-0 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <p
              className={cn("min-w-0 break-words text-sm font-semibold", live ? "text-foreground" : "text-muted-foreground")}
              data-share-title
            >
              {titleChatPath ? (
                <Link
                  to={titleChatPath}
                  className="rounded-sm underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-share-title-link
                >
                  {name}
                </Link>
              ) : (
                name
              )}
            </p>
            {chip ? (
              <SharingStateBadge
                tone={chip.tone}
                data-share-state={live ? share.state : "ended"}
                data-share-copy-follow={share.kind === "readonly" && live ? (following ? "live" : "copy") : undefined}
              >
                {chip.text}
              </SharingStateBadge>
            ) : null}
          </div>
          <p className="text-xs leading-5 text-muted-foreground" data-share-meta>
            {metaParts.map((part, index) => (
              <span key={`${index}-${part}`}>{index < metaParts.length - 1 ? `${part} · ` : part}</span>
            ))}
          </p>
          {share.kind === "files" && documents.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5 pt-0.5" aria-label="Documents">
              {documents.map((doc) => (
                <li
                  key={doc.filename}
                  className={cn(
                    "inline-flex min-w-0 max-w-full items-start gap-1 rounded-md bg-muted px-2 py-0.5 text-xs",
                    struck(doc) ? "text-muted-foreground line-through" : "text-foreground",
                  )}
                  title={struck(doc) ? "Turned off: not shared now" : undefined}
                  data-share-document={doc.filename}
                  translate="no"
                >
                  <FileText className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{doc.filename}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <div className={SHARE_ROW_ACTIONS_CLASS}>
          {open}
          {usable && share.hasLink ? (
            <RowAction icon={Copy} disabled={busy} onClick={handlers.onCopyLink}>
              Copy link
            </RowAction>
          ) : null}
          {more.length > 0 ? (
            <RowActionsDropdown
              items={more}
              ariaLabel={`More for ${name}`}
              trigger={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn(SHARING_ACTION_CLASS, "w-11 shrink-0 px-0 sm:w-8")}
                  disabled={busy}
                  aria-label={`More for ${name}`}
                >
                  <MoreHorizontal aria-hidden="true" />
                </Button>
              }
            />
          ) : null}
          {live ? (
            <RowAction
              destructive
              icon={Trash2}
              disabled={busy}
              onClick={handlers.onStop}
              className={SHARE_ROW_STOP_CLASS}
            >
              Stop sharing
            </RowAction>
          ) : null}
        </div>
      </div>
    </li>
  );
}
