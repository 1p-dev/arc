import { useState } from "react";
import { Link } from "react-router-dom";

import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { ChatMeaningStatus } from "@/gateway/chatMeaningApi";
import type { PurposeLists } from "@/gateway/modelPurposesApi";
import { chatMeaningModelName } from "./chat-meaning-model";

/**
 * The model Search chats by meaning is built on, and the rebuild onto another. The vectors stay on the model that
 * made them: reordering Embedding Models moves nothing by itself, and when the first model there differs, this
 * section offers "Rebuild on <model>…", which asks first, because it embeds every chat again on the operator's
 * account (private-repo/1p/plans/semantic-chat-search/sections/02-the-built-in-chat-provider.md#the-operators-switch).
 */

const ROW_CLASS = "flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5";
/** The section's buttons: the toolbar's h-8 from 640px and a 44px press on a phone, one size for all (ui-design). */
const ACTION_CLASS = "h-11 shrink-0 gap-1.5 px-3 text-xs sm:h-8";

/** What the operator did to the bound model, and what undoes it, as this section says it. */
const MODEL_OFF = {
  "turned-off": { is: "Turned off for Memory search", undo: (name: string) => `turn ${name} back on` },
  ignored: { is: "Ignored", undo: (name: string) => `stop ignoring ${name}` },
  "turned-off-and-ignored": { is: "Turned off for Memory search and ignored", undo: () => "undo both" },
};

export function ChatMeaningModelSection({
  status,
  lists,
  onRebuild,
}: {
  status: ChatMeaningStatus;
  lists: PurposeLists | undefined;
  /** Rebuilds on the model the page offered; throws with the runtime's words when refused. */
  onRebuild: (to: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const bound = status.bound ? chatMeaningModelName(status.bound, lists) : null;
  const first = status.first ? chatMeaningModelName(status.first, lists) : null;
  const to = status.rebuildTo ? chatMeaningModelName(status.rebuildTo, lists) : null;
  const billed = bound ?? first;
  const off = status.modelOff ? MODEL_OFF[status.modelOff] : null;
  const paused = status.on ? off : null;

  return (
    <section aria-labelledby="chat-meaning-model-heading" className="space-y-4" data-chat-meaning-model>
      <SectionHeader
        headingId="chat-meaning-model-heading"
        title="Model"
        testId="chat-meaning-model-header"
        description="Meaning search stays on the model it was built with. Changing the order on Memory search moves nothing by itself."
      />
      <div className={SECTION_LIST_CLASS}>
        <div className={ROW_CLASS}>
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-medium text-foreground" data-chat-meaning-bound>
              {bound
                ? `Built on ${bound.name} (${bound.provider}).`
                : first
                  ? `Starts on ${first.name} (${first.provider}), the first model on Memory search.`
                  : "No embedding model can serve right now."}
            </p>
            {off || !billed || billed.canBill ? (
              <p className="text-sm text-muted-foreground">
                {off
                  ? `${off.is}, so it isn't used now.`
                  : billed
                    ? `It bills your ${billed.provider} account${status.account ? ` (${status.account})` : ""}, for embeddings only.`
                    : "Connect a provider that embeds on Accounts & Pools, then switch this on."}
              </p>
            ) : null}
          </div>
          <Button asChild size="sm" variant="outline" className={ACTION_CLASS}>
            <Link to={billed ? "/admin/routing/other/embeddings" : "/admin/accounts"}>
              {billed ? "Open Memory search" : "Open Accounts & Pools"}
            </Link>
          </Button>
        </div>
        {to && bound ? (
          <div className={ROW_CLASS} data-chat-meaning-rebuild>
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-medium text-foreground">Your first embedding model is now {to.name}.</p>
              <p className="text-sm text-muted-foreground">
                {paused
                  ? `Searching by meaning stays paused until you ${paused.undo(bound.name)} or rebuild on ${to.name}.`
                  : `Search stays on ${bound.name} until you rebuild on ${to.name}.`}
              </p>
            </div>
            <Button type="button" size="sm" variant="outline" className={ACTION_CLASS} onClick={() => setAsking(true)}>
              Rebuild on {to.name}…
            </Button>
          </div>
        ) : null}
      </div>
      {to && bound && status.rebuildTo ? (
        <AlertDialog open={asking} onOpenChange={setAsking}>
          <AlertDialogContent data-assist-surface="Rebuild chat meaning search">
            <AlertDialogHeader>
              <AlertDialogTitle>Rebuild on {to.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                Chat meaning search is built on {bound.name}. Rebuilding embeds every chat's title and summaries again
                with {to.name}, on your {to.provider} account. Until it finishes, newest chats first, meaning search
                finds only the chats rebuilt so far. It never moves model any other way.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{paused ? "Stay paused" : `Keep ${bound.name}`}</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  const target = status.rebuildTo?.key;
                  if (target) onRebuild(target);
                }}
              >
                Rebuild on {to.name}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </section>
  );
}
