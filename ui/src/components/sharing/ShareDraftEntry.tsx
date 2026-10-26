/**
 * A new files share: the chat's file tabs to turn on, a name, the expiry, and
 * Make link (`shares.create`, a person's call). The link it answers is shown at
 * once in the share's entry; afterwards it is read again only by `shares.get`.
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createShare } from "@/gateway/sharesApi";
import { ShareDocumentsList } from "./ShareDocumentsList";
import { ShareExpiryField } from "./ShareExpiryField";
import { useShareAction } from "./useShareAction";

const DEFAULT_EXPIRY_DAYS = 30;

export function ShareDraftEntry({
  sessionKey,
  stagedTabIds = [],
  onMade,
  onCancel,
}: {
  sessionKey: string;
  stagedTabIds?: readonly string[];
  onMade: (made: { shareId: string; link: string | null }) => void;
  onCancel: () => void;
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
    <article data-share-draft className="space-y-3 rounded-xl border border-dashed border-border p-3">
      <h3 className="text-sm font-medium text-foreground">New share</h3>
      <label className="block space-y-1 text-xs">
        <span className="font-medium text-foreground">Name</span>
        <Input value={name} maxLength={200} placeholder="Optional" onChange={(event) => setName(event.target.value)} />
      </label>
      <ShareDocumentsList sessionKey={sessionKey} share={null} staged={staged} busy={action.busy} onStage={setStaged} />
      <ShareExpiryField value={expiry} onChange={setExpiry} disabled={action.busy} />
      {action.failure ? (
        <p role="alert" className="text-[11px] text-destructive">
          {action.failure.sentence}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" disabled={action.busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" size="sm" disabled={action.busy || staged.length === 0} onClick={() => void make()}>
          Make link
        </Button>
      </div>
    </article>
  );
}
