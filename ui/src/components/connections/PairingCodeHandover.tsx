import { Copy } from "lucide-react";

import { ShareLink } from "@/components/connections/ShareLink";
import { CONNECTIONS_PAGE_LABEL, CONNECTIONS_REQUESTS_PATH, CONNECTIONS_TAB_LABELS } from "@/components/connections/tabs";
import { copyText } from "@/lib/copy-text";

/**
 * The code of a request this installation made, handed to the person who has
 * to get it to somebody else: the code in a copy box, what to do with it, and
 * the PATH of the other person's Requests tab in a copy box of its own.
 *
 * One component for the two places a person meets their code, the Connections
 * page and the chat's copy box, so the two cannot tell them different things.
 *
 * THE CODE IS A SECRET THIS INSTALLATION MINTED (pairing wire 4). The other
 * installation never has it: the person sends it to their friend, the friend
 * pastes it in, and both installations then prove to each other that they hold
 * it. So the sentence here is about WHO IT IS SENT TO, which is the whole human
 * part. It is long, so it is copied and never read out; it is drawn whole and
 * wraps at its hyphens, because a secret cut off by an ellipsis invites
 * somebody to retype the part they can see.
 *
 * A PATH, NOT A LINK, for where it goes: the other person is on another
 * installation, and a link made here would open a machine they cannot sign in
 * to.
 */
export function PairingCodeHandover({ code }: { code: string }) {
  return (
    <>
      <div className="flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-muted/40 pl-2">
        <code
          className="min-w-0 flex-1 break-words py-1.5 font-mono text-sm font-semibold text-foreground"
          translate="no"
          data-a2a-pairing-code=""
        >
          {code}
        </code>
        <button
          type="button"
          onClick={() => copyText(code, "Code")}
          className="flex h-11 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:h-8"
        >
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          Copy code
        </button>
      </div>
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        Send this code, whole, to the person who owns the agent, in a message only they will read. Whoever enters it is
        who gets connected, so it goes to them and nowhere else. They paste it on their own Player One, under {CONNECTIONS_PAGE_LABEL},{" "}
        {CONNECTIONS_TAB_LABELS.requests}. This is the path to send them; it opens on their address, not yours.
      </p>
      <ShareLink
        url={CONNECTIONS_REQUESTS_PATH}
        label="Path"
        className="mt-1 rounded-md border border-border bg-muted/40 pl-2"
      />
    </>
  );
}
