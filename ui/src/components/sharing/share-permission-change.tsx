/**
 * The `share` kind of the agent's approval card (D7): what the agent asks to
 * widen, read from the entry's `change` and drawn under the card's question.
 *
 * Every document is drawn as its workspace-relative path, basename bold and
 * directory muted, with the workspace's name (finding 13): a title the agent
 * chose is never read, so a private file cannot hide behind a familiar name.
 * An `ask` shows the owner's host as text and never a link (finding 29). An
 * `awake` names the share and says what Always grants (findings 5, 11).
 */

import { Share } from "lucide-react";
import type { ReactNode } from "react";
import { expiryWords, type ShareChange, type SharePick } from "./share-permission-change-read";
import { PeerText } from "./PeerText";

function filesWord(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

function named(name: string | null, fallback: string): ReactNode {
  return name && name.trim() ? <PeerText value={name} clip={false} className="font-medium" /> : fallback;
}

/**
 * What the change does, as the end of "<agent> wants to …" and of the answered
 * sentences (operator, 2026-10-27: the card's headline listed every path in
 * full and the list under it listed them again). The list under it still names
 * every file by its path and workspace (finding 13); the headline counts them.
 */
export function ShareChangeWhat({ change }: { change: ShareChange }): ReactNode {
  switch (change.action) {
    case "create":
      if (change.shareKind === "files") {
        return change.documents.length === 0 ? (
          <>let agents from other installations work with yours in this chat, as {named(change.name, "a new share")}, with no files yet</>
        ) : (
          <>
            share {filesWord(change.documents.length)} by link as {named(change.name, "a new share")}
          </>
        );
      }
      if (change.shareKind === "readonly") {
        return (
          <>
            make a {change.live ? "Live " : ""}read-only copy of this chat that{" "}
            {change.access === "signed_in" ? "people signed in here" : "anyone with the link"} can read, as{" "}
            {named(change.name, "a copy")}
          </>
        );
      }
      if (change.shareKind === "chat") {
        return <>make an invite link to this chat</>;
      }
      return (
        <>
          open the agent <PeerText value={change.agentId} clip={false} /> to anyone with its address
        </>
      );
    case "add":
      return (
        <>
          add {filesWord(change.documents.length)} to {named(change.shareName, "a share")}
        </>
      );
    case "invite":
      return (
        <>
          give <PeerText value={change.to.name} clip={false} /> the link to {named(change.shareName, "a share")}
        </>
      );
    case "ask":
      return (
        <>
          join a share at <PeerText value={change.linkHost} clip={false} />
        </>
      );
    case "awake":
      return change.sender === "anyone" ? (
        <>let everyone in {named(change.shareName, "a share")} wake this chat</>
      ) : (
        <>
          let <PeerText value={change.sender.name} clip={false} /> wake this chat from {named(change.shareName, "a share")}
        </>
      );
    case "update":
      return change.shareName ? <>change {named(change.shareName, "a share")}</> : <>change this chat's daily wake limit</>;
  }
}

export function ShareChangeIcon() {
  return <Share aria-hidden className="h-4 w-4 shrink-0 text-[hsl(var(--share))]" />;
}

function directoryOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut > 0 ? path.slice(0, cut + 1) : "";
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** One document by its path: the directory muted, the basename bold, the workspace's name after. */
export function SharePickRow({ pick }: { pick: SharePick }) {
  return (
    <li data-share-pick={`${pick.workspaceId}:${pick.path}`} className="flex min-w-0 items-baseline gap-1 text-[11px]">
      <bdi className="min-w-0 truncate font-mono" title={pick.path}>
        <span className="text-muted-foreground">{directoryOf(pick.path)}</span>
        <span className="font-semibold text-foreground">{basenameOf(pick.path)}</span>
      </bdi>
      <span className="shrink-0 text-muted-foreground">
        in <PeerText value={pick.workspaceName ?? pick.workspaceId} />
      </span>
    </li>
  );
}

function Chip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex max-w-full items-center rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground/75">
      {children}
    </span>
  );
}

function AlwaysGrant({ name }: { name: string | null }) {
  return (
    <p className="mt-1 text-[11px] text-muted-foreground">
      {name === null ? "Their agents' words" : <><PeerText value={name} />'s agent's words</>} run your agent here with its tools.
    </p>
  );
}

export function ShareChangeDetail({ change }: { change: ShareChange }) {
  switch (change.action) {
    case "create":
      if (change.shareKind === "files") {
        return (
          <div className="mt-1.5">
            <ul className="space-y-0.5">{change.documents.map((pick) => <SharePickRow key={`${pick.workspaceId}:${pick.path}`} pick={pick} />)}</ul>
            <div className="mt-1 flex flex-wrap gap-1"><Chip>{expiryWords(change.expiresInDays)}</Chip></div>
          </div>
        );
      }
      if (change.shareKind === "readonly") {
        return (
          <div className="mt-1.5">
            <div className="flex flex-wrap gap-1">
              <Chip>{change.live ? "Live: follows the chat" : "Read-only copy"}</Chip>
              <Chip>{change.access === "signed_in" ? "Only people signed in here" : "Anyone with the link"}</Chip>
              <Chip>{change.includeToolDetails ? "Tool details included" : "Tool steps by name only"}</Chip>
              <Chip>{change.operatorLabel === "operator" ? "You are shown as Operator" : "Your name is shown"}</Chip>
              <Chip>{expiryWords(change.expiresInDays)}</Chip>
            </div>
            {change.includeFiles && change.files.length > 0 ? (
              <ul className="mt-1 space-y-0.5" aria-label="Files to preview">
                {change.files.map((pick) => (
                  <SharePickRow key={`${pick.workspaceId}:${pick.path}`} pick={pick} />
                ))}
              </ul>
            ) : null}
          </div>
        );
      }
      if (change.shareKind === "chat") {
        return (
          <div className="mt-1.5 flex flex-wrap gap-1">
            <Chip>An invite link to this chat</Chip>
            <Chip>{expiryWords(change.expiresInDays)}</Chip>
            <Chip>{change.maxUses === null ? "No limit on uses" : `Up to ${change.maxUses} uses`}</Chip>
          </div>
        );
      }
      return (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {change.terms.map(([key, value]) => (
            <Chip key={key}>
              <PeerText value={`${key}: ${value}`} />
            </Chip>
          ))}
        </div>
      );
    case "add":
      return (
        <div className="mt-1.5">
          <p className="text-[11px] text-muted-foreground">To <PeerText value={change.shareName} /></p>
          <ul className="mt-0.5 space-y-0.5">{change.documents.map((pick) => <SharePickRow key={`${pick.workspaceId}:${pick.path}`} pick={pick} />)}</ul>
        </div>
      );
    case "invite":
      return (
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          <PeerText value={change.to.name} className="font-medium text-foreground" />,{" "}
          {change.to.kind === "paired" ? "a paired installation" : <>a member of <PeerText value={change.shareName} /></>}
        </p>
      );
    case "ask":
      return (
        <div className="mt-1.5 space-y-0.5 text-[11px] text-muted-foreground">
          <p>
            A share at <PeerText value={change.linkHost} className="font-medium text-foreground" />, taken by{" "}
            <PeerText value={change.agentName} />
          </p>
          {change.from ? (
            <p data-share-claimed-sender>
              Says the link came from <PeerText value={change.from} /> (their claim)
            </p>
          ) : null}
        </div>
      );
    case "awake":
      return (
        <div className="mt-1.5 text-[11px] text-muted-foreground">
          <p>
            {change.sender === "anyone" ? "Anyone" : <><PeerText value={change.sender.name} className="font-medium text-foreground" />'s agent</>}{" "}
            in <PeerText value={change.shareName} />
          </p>
          <AlwaysGrant name={change.sender === "anyone" ? null : change.sender.name} />
        </div>
      );
    case "update":
      return (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {change.shareName ? <Chip><PeerText value={change.shareName} /></Chip> : null}
          {change.chips.map((chip) => (
            <Chip key={chip}>
              <PeerText value={chip} />
            </Chip>
          ))}
        </div>
      );
  }
}
