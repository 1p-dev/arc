import type { SearchHit } from "@/gateway/jobsApi";
import { cn } from "@/lib/utils";

/**
 * Who said a chat hit, on the Search page: the operator, the chat's agent,
 * another agent, a visitor or an external sender, as the runtime decided it
 * from the chat and the message role (audit item A3). A visitor's or an
 * external sender's row is drawn in the warning tone, so the operator can tell
 * a stranger's words from their own at a glance.
 *
 * Text only: the label is rendered as a React text node, never as markup, so
 * nothing in it can reach the page as HTML (audit item C17). An older runtime
 * sends no speaker, and the chip falls back to the raw message role.
 */
export function SearchHitSpeakerChip({ hit, className }: { hit: SearchHit; className?: string }) {
  const label = hit.speaker?.label ?? hit.message_role;
  if (!label) {
    return null;
  }
  return (
    <span
      data-speaker-kind={hit.speaker?.kind}
      className={cn(
        "rounded px-1.5 py-0.5 font-medium shrink-0",
        hit.speaker?.untrusted ? "bg-warning/15 text-warning" : "bg-muted text-muted-foreground",
        className,
      )}
    >
      {label}
    </span>
  );
}

/** The mark on a public sandboxed agent's chat: its messages are visitors'. */
export function PublicChatBadge({ hit }: { hit: SearchHit }) {
  if (hit.public_chat !== true) {
    return null;
  }
  return (
    <span
      title="A public sandboxed agent's chat: its user messages are visitors' words."
      className="rounded px-1.5 py-0.5 font-medium shrink-0 bg-warning/15 text-warning"
    >
      Public chat
    </span>
  );
}
