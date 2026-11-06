// The composer of a chat with a shared agent says who else will read it.
//
// `private-repo/1p/plans/a2a-agent-sharing/sections/02-conversations.md`: "The shared composer must
// make its external audience clear." A person typing into a chat with an
// imported agent is typing to another installation, and nothing else on the
// screen says so at the moment they are typing -- the badge in the transcript
// is about messages already sent.
//
// It is a plain muted line under the composer (`BelowComposerRow`, on the left
// of the page's "LLM only" footnote), not a tint or an icon alone: `dev-skills/ui-design` is firm that a meaning carried only by colour
// says nothing to a screen reader and nothing in forced colours. The words come
// from `lib/a2a-connections`, which owns this feature's copy, so the composer,
// the roster and the Connections page cannot drift into three descriptions of
// one connection.
//
// A separate module rather than another block inside composer.tsx, which is
// already 1,796 lines (operator ruling 2026-09-19: an existing file over about
// 500 lines gets an extracted module, not an append).
import { Globe } from "lucide-react";

import { externalAudienceNotice } from "@/lib/a2a-connections";
import { cn } from "@/lib/utils";

export function ExternalAudienceNotice({
  agentDisplayName,
  className,
}: {
  agentDisplayName: string;
  className?: string;
}) {
  return (
    <p
      className={cn("flex items-start gap-1.5 text-xs text-muted-foreground", className)}
      data-external-audience-notice="true"
    >
      <Globe className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{externalAudienceNotice(agentDisplayName)}</span>
    </p>
  );
}
