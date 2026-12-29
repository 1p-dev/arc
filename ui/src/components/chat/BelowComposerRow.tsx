// The row under the composer: who else reads this chat on the left, and the
// page's own footnote to the composer ("LLM only", "Back to agentic") on the
// right.
//
// The left side is one of two twin lines, never both: in a chat with an
// imported agent, that the words go to the instance that shares it
// (`ExternalAudienceNotice`); in a chat another instance started with an agent
// that runs here, who the owner is talking to and what the other side sees
// (`SharedChatComposerNotice`, or the runtime's refusal in its place).
//
// Both lines used to sit inside the composer's frame, above the input, where
// they were squashed against the text the person was typing (operator,
// 2026-09-23: "it should come under the chat input on the left, same row as
// *LLM only"). One row owns them and the footnote so they share a line when
// there is room and wrap cleanly when there is not: the sentence takes what is
// left after the footnote, and on a narrow composer the footnote drops to its
// own line, still on the right.
//
// IN THE BAND OR IN THE FLOW. A floating composer reserves a band below itself
// (composer.tsx pads 2rem), and there the row is laid over that band so it
// adds no height and nothing under the composer moves when the agent changes.
// A flat or compact composer has no band, so the row takes its own space.
//
// A separate module rather than another block inside composer.tsx, which is
// well over the size where an extracted module is the rule (operator ruling
// 2026-09-19).
import type { ReactNode } from "react";

import { ExternalAudienceNotice } from "@/components/chat/ExternalAudienceNotice";
import { useHostedChat } from "@/components/chat/hosted-chat-context";
import { SharedChatComposerNotice } from "@/components/chat/SharedChatComposerNotice";
import { cn } from "@/lib/utils";

export function BelowComposerRow({
  leading,
  externalAudienceAgentName,
  footnote,
  inBand,
}: {
  /** Optional left-hand line owned by the page (e.g. which project a new chat lands in). */
  leading?: ReactNode;
  /** The imported agent's display name, or null in a chat that stays on this instance. */
  externalAudienceAgentName: string | null;
  /** The page's right-hand footnote to the composer, if it has one. */
  footnote?: ReactNode;
  /** The composer reserves a band below itself for this row to sit in. */
  inBand: boolean;
}) {
  const hosted = useHostedChat();
  if (!leading && !externalAudienceAgentName && !footnote && !hosted) return null;
  return (
    <div
      className={cn(
        // `empty:hidden`: a shared chat whose line has nothing true to say (a
        // sandboxed agent's) leaves the row with no children at all.
        "flex flex-wrap items-start gap-x-4 gap-y-1 empty:hidden",
        // pr-6 lands the footnote where it sat when the page positioned it
        // itself: 36px in from the edge of the centred column.
        inBand ? "absolute inset-x-0 top-full mt-2.5 pl-5 pr-6" : "px-5 pb-1.5 pt-2.5",
      )}
      data-below-composer-row="true"
    >
      {leading ? (
        <div className="min-w-0 flex-1">{leading}</div>
      ) : externalAudienceAgentName ? (
        <ExternalAudienceNotice agentDisplayName={externalAudienceAgentName} className="min-w-0 flex-1 basis-64" />
      ) : (
        <SharedChatComposerNotice className="min-w-0 flex-1 basis-64" />
      )}
      {/* The same 16px first line as the notice beside it (text-xs, leading-4),
          so the two read as one line: a superscript in the footnote must not
          make its line box taller than the notice's. */}
      {footnote ? <div className="ml-auto flex h-4 shrink-0 items-center leading-4">{footnote}</div> : null}
    </div>
  );
}
