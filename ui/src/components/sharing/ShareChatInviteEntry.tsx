/**
 * The chat kind (Q19), in a chat another installation started with one of this
 * installation's shared agents: a link another connection that already has
 * access to this agent can use to join the chat. It replaces "Invite to this
 * chat". The link is made on a click and shown once; chat-kind shares are not
 * in the chat's by-session list (U9), so they are managed on Admin → Sharing.
 */

import { useState } from "react";
import { ShareLink } from "@/components/connections/ShareLink";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createShare } from "@/gateway/sharesApi";
import { isShareJoinLink } from "@/lib/sharing-vocabulary";
import { ShareExpiryField } from "./ShareExpiryField";
import { SHARE_SMALL_BUTTON, ShareFailure, ShareSection } from "./ShareSection";
import { useShareAction } from "./useShareAction";

export function ShareChatInviteEntry({ sessionKey }: { sessionKey: string }) {
  const action = useShareAction(sessionKey);
  const [expiry, setExpiry] = useState<number | null>(7);
  const [uses, setUses] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const parsedUses = uses.trim() === "" ? null : Number(uses);
  const usesValid = parsedUses === null || (Number.isInteger(parsedUses) && parsedUses >= 1 && parsedUses <= 10_000);

  const make = async () => {
    const made = await action.run((gw) =>
      createShare(gw, { sessionKey, kind: "chat", expiresInDays: expiry, maxUses: parsedUses }),
    );
    if (made) setLink(isShareJoinLink(made.link) ? made.link : null);
  };

  return (
    <ShareSection data-share-chat-invite title="Invite to this chat" aria-label="Invite to this chat">
      <p className="text-xs text-muted-foreground">
        Another connection that already has access to this agent can use the link to join this chat. It gives nobody
        else access to anything.
      </p>
      {link ? (
        <ShareLink url={link} label="Invite link" clickToCopy className="min-h-9 rounded-lg border border-input bg-background pl-1 pr-1" />
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 py-1">
          <ShareExpiryField value={expiry} onChange={setExpiry} disabled={action.busy} />
          <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            Most uses
            <Input
              aria-label="Most uses"
              inputMode="numeric"
              className="h-8 w-24 rounded-lg px-2.5 text-sm"
              placeholder="No limit"
              value={uses}
              onChange={(event) => setUses(event.target.value)}
            />
          </label>
          <Button
            type="button"
            size="sm"
            className={`${SHARE_SMALL_BUTTON} ml-auto`}
            disabled={action.busy || !usesValid}
            onClick={() => void make()}
          >
            Make invite link
          </Button>
        </div>
      )}
      <ShareFailure sentence={action.failure?.sentence} />
      <p className="text-xs text-muted-foreground">Invite links you have made are listed on Admin, Sharing.</p>
    </ShareSection>
  );
}
