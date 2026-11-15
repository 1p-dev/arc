import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { copyText } from "@/lib/copy-text";
import { PeerText } from "./PeerText";
import { ShareChangeIcon } from "./share-permission-change";
import { expiryWords, type ShareChange } from "./share-permission-change-read";

type Created = Extract<ShareChange, { action: "create" }>;

function filesWord(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}

function Title({ change }: { change: Created }) {
  if (change.shareKind === "chat") return <>The invite link to this chat is ready</>;
  if (change.shareKind === "readonly") return <>The read-only copy of this chat is ready</>;
  const name = change.name.trim();
  if (change.shareKind === "agent") {
    return name ? (
      <>
        <PeerText value={name} clip={false} /> is open to anyone with the link
      </>
    ) : (
      <>The agent is open to anyone with the link</>
    );
  }
  return name ? (
    <>
      <PeerText value={name} clip={false} /> is shared
    </>
  ) : (
    <>Your share is ready</>
  );
}

function detailOf(change: Created): string {
  if (change.shareKind === "files") return `${filesWord(change.documents.length)}. ${expiryWords(change.expiresInDays)}.`;
  if (change.shareKind === "readonly") {
    return `${change.includeToolDetails ? "Tool details included" : "Tool steps by name only"}. ${expiryWords(change.expiresInDays)}.`;
  }
  if (change.shareKind === "chat") {
    return `${expiryWords(change.expiresInDays)}. ${change.maxUses === null ? "No limit on uses" : `Up to ${change.maxUses} uses`}.`;
  }
  return "";
}

function helpOf(change: Created): string {
  if (change.shareKind === "files") {
    return "Send this link to the people you want to share with. Their Player One asks to join, and you approve each request.";
  }
  if (change.shareKind === "chat") return "Send this link to the person you are inviting.";
  if (change.shareKind === "readonly") {
    return "Anyone with this link can read the copy. End it from the Share dialog or the Sharing page.";
  }
  return "Anyone with this link can talk to the agent.";
}

/**
 * The share an approved `create` made, with its link, once, as a card in the
 * thread (D7; operator, 2026-10-27: the answered line, the small grey link and
 * the note under it were "a very poor experience"). The caller reads the link
 * with `shareLinkFromEntryCopy`, and nothing else draws it (finding 28).
 */
export function ShareCopyBox({ change, link }: { change: Created; link: string }) {
  const detail = detailOf(change);
  return (
    <Notice thread data-share-copy-box="">
      <ShareChangeIcon />
      <NoticeTitle>
        <Title change={change} />
      </NoticeTitle>
      {detail ? <NoticeText>{detail}</NoticeText> : null}
      <div className="mt-2 flex min-w-0 items-center gap-2">
        <code
          className="min-w-0 flex-1 truncate rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-[13px] text-foreground"
          title={link}
          translate="no"
        >
          {link}
        </code>
        <Button type="button" size="sm" variant="outline" className="shrink-0" onClick={() => copyText(link, "Link")}>
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          Copy link
        </Button>
      </div>
      <NoticeText className="mt-2">{helpOf(change)}</NoticeText>
    </Notice>
  );
}
