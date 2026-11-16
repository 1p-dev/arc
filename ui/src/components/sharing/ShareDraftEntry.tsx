/**
 * A new files share: the chat's file tabs to turn on (none is fine: the agents
 * join and work in the chat, and files are added later), a name, the expiry,
 * and Make link (`shares.create`, a person's call). The link it answers is
 * shown at once in the share's entry; afterwards it is read again only by
 * `shares.get`.
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createShare } from "@/gateway/sharesApi";
import { ShareDocumentsList } from "./ShareDocumentsList";
import { ShareExpiryField } from "./ShareExpiryField";
import { SHARE_SMALL_BUTTON, ShareFailure, ShareSection } from "./ShareSection";
import { useShareAction } from "./useShareAction";

const DEFAULT_EXPIRY_DAYS = 30;

export function ShareDraftEntry({
  sessionKey,
  stagedTabIds = [],
  heading = "New share",
  onMade,
  onCancel,
}: {
  sessionKey: string;
  stagedTabIds?: readonly string[];
  /** Null when the form is the only thing under its choice. */
  heading?: string | null;
  onMade: (made: { shareId: string; link: string | null }) => void;
  /** Absent when there is nothing to go back to. */
  onCancel?: () => void;
}) {
  const action = useShareAction(sessionKey);
  const [staged, setStaged] = useState<string[]>([...stagedTabIds]);
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState<number | null>(DEFAULT_EXPIRY_DAYS);

  const make = async () => {
    const made = await action.run((gw) =>
      createShare(gw, {
        sessionKey,
        kind: "files",
        ...(name.trim() ? { name: name.trim() } : {}),
        documents: staged.map((tabId) => ({ tabId })),
        expiresInDays: expiry,
      }),
    );
    if (made?.share) onMade({ shareId: made.share.shareId, link: made.link });
  };

  return (
    <article data-share-draft aria-label="New share" className="min-w-0 py-4">
      {heading ? <h3 className="pb-3 text-sm font-semibold text-foreground">{heading}</h3> : null}
      <div className="min-w-0 divide-y divide-border">
        <ShareSection title="Name">
          <Input
            aria-label="Name"
            className="h-8 rounded-lg px-2.5 text-sm"
            value={name}
            maxLength={200}
            placeholder="Optional"
            onChange={(event) => setName(event.target.value)}
          />
        </ShareSection>
        <ShareSection title="Files (optional)">
          <ShareDocumentsList sessionKey={sessionKey} share={null} staged={staged} busy={action.busy} onStage={setStaged} />
        </ShareSection>
        <ShareSection title="Link">
          <ShareExpiryField value={expiry} onChange={setExpiry} disabled={action.busy} />
        </ShareSection>
      </div>
      <ShareFailure sentence={action.failure?.sentence} />
      <div className="flex justify-end gap-2 pt-3">
        {onCancel ? (
          <Button type="button" size="sm" variant="ghost" className={SHARE_SMALL_BUTTON} disabled={action.busy} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          className={SHARE_SMALL_BUTTON}
          disabled={action.busy}
          onClick={() => void make()}
        >
          Make link
        </Button>
      </div>
    </article>
  );
}
