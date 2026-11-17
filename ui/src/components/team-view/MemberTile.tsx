import { AlertTriangle } from "lucide-react";
import { useRef } from "react";

import { NamePopup, NamePopupText } from "@/components/name-popup";
import { cn } from "@/lib/utils";
import { MemberFace } from "@/pages/teams/MemberFace";
import { roleLabel } from "@/pages/teams/team-members";
import { WARNING_TEXT } from "@/components/warning-text";
import { useKeepFocus } from "./focus-rescue";
import type { TeamViewEntry } from "./types";
import { growthClass, type Phase } from "./use-growth";

/** The tile's second line and the popup's role: the role as written, or Missing for an agent that no longer exists. */
function roleWords(entry: TeamViewEntry): string {
  return entry.agent.kind === "missing" ? "Missing" : roleLabel(entry.role);
}

/**
 * A member in the team view: a 44px face with the name and the title (the role, when it has no title) under it,
 * about 88px wide, as a node of the chart was. A button: on the Teams page it opens the member's sheet (`onOpen`);
 * elsewhere the view is read only and a press shows the popup. The popup says the whole name, which the tile cuts
 * short, with the title and the role. A member whose agent is outside the project the members are checked against
 * wears a warning mark at its face, and says so to a screen reader; a missing agent keeps its place with the
 * crossed-out face and "Missing".
 */
export function MemberTile({
  entry,
  phase,
  projectName,
  onOpen,
}: {
  entry: TeamViewEntry;
  phase: Phase;
  /** The project the members are checked against, for the warning's words. */
  projectName: string | null;
  onOpen?: (agentId: string) => void;
}) {
  const { agent } = entry;
  const buttonRef = useRef<HTMLButtonElement>(null);
  useKeepFocus(buttonRef, phase === "leaving");
  const missing = agent.kind === "missing";
  const role = roleWords(entry);
  const line = missing ? "Missing" : entry.title || role;
  return (
    <NamePopup
      id={entry.agentId}
      onPress={onOpen ? () => onOpen(entry.agentId) : undefined}
      content={<NamePopupText name={agent.name} detail={entry.title ? `${entry.title} · ${role}` : role} warning={missing} />}
    >
      <button
        ref={buttonRef}
        type="button"
        data-team-view-member={entry.agentId}
        // A member on its way out is out of the tab order and the accessibility tree at once.
        {...(phase === "leaving" ? { inert: "" } : {})}
        className={cn(
          "flex w-[5.5rem] flex-col items-center gap-1 rounded-xl px-1 py-1.5 text-center transition-colors duration-150 hover:bg-accent",
          growthClass(phase),
        )}
      >
        <span className="relative">
          <MemberFace agent={agent} shape="round" className="h-11 w-11" />
          {entry.outside ? (
            <span className="absolute -right-1 -top-1 rounded-full bg-card p-0.5 [corner-shape:round]" data-team-view-warning>
              <AlertTriangle aria-hidden className={cn("h-3.5 w-3.5", WARNING_TEXT)} />
              <span className="sr-only">Not in {projectName ?? "the selected project"}</span>
            </span>
          ) : null}
        </span>
        <span className="w-full truncate text-xs font-medium text-foreground">{agent.name}</span>
        <span className={cn("w-full truncate text-[10px]", missing ? WARNING_TEXT : "text-muted-foreground")}>{line}</span>
      </button>
    </NamePopup>
  );
}
