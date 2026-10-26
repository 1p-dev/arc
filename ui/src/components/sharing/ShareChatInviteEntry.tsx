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
    <article data-share-chat-invite className="space-y-3 rounded-xl border border-border p-3">
      <h3 className="text-sm font-medium text-foreground">Invite to this chat</h3>
      <p className="text-[11px] text-muted-foreground">
        Another connection that already has access to this agent can use the link to join this chat. It gives nobody
        else access to anything.
      </p>
      {link ? (
        <ShareLink url={link} label="Invite link" className="rounded-md border border-border bg-muted/40 pl-2" />
      ) : (
        <>
          <ShareExpiryField value={expiry} onChange={setExpiry} disabled={action.busy} />
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">Most uses</span>
            <Input
              aria-label="Most uses"
              inputMode="numeric"
              className="h-8 w-28"
              placeholder="No limit"
              value={uses}
              onChange={(event) => setUses(event.target.value)}
            />
          </label>
          <div className="flex justify-end">
            <Button type="button" size="sm" disabled={action.busy || !usesValid} onClick={() => void make()}>
              Make invite link
            </Button>
          </div>
        </>
      )}
      {action.failure ? (
        <p role="alert" className="text-[11px] text-destructive">
          {action.failure.sentence}
        </p>
      ) : null}
      <p className="text-[11px] text-muted-foreground">Invite links you have made are listed on Admin, Sharing.</p>
    </article>
  );
}
