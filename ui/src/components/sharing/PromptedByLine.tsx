import { ForeignAgentLabel } from "./ForeignAgentLabel";
import { PeerText } from "./PeerText";
import type { PromptedBy } from "./permission-entry-share";

/**
 * "While taking in <name>'s agent's words", under the Foreign agent label, on
 * any approval card a member's words prompted (finding 5): a `mode` card as
 * much as a `share` one, since that is where a foreign agent's dodgy words
 * would ask for more.
 */
export function PromptedByLine({ promptedBy }: { promptedBy: PromptedBy }) {
  return (
    <p data-permission-request-prompted-by className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
      <ForeignAgentLabel />
      <span className="min-w-0">
        While taking in <PeerText value={promptedBy.name} className="font-medium text-foreground" />'s agent's words
      </span>
    </p>
  );
}
