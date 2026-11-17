import { useRef, useState } from "react";

import { LabelledDivider } from "@/components/chat-settings/LabelledDivider";
import { NamePopupGroup } from "@/components/name-popup";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { cn } from "@/lib/utils";
import { MemberTile } from "./MemberTile";
import { RoleGroupStack } from "./RoleGroupStack";
import { groupTeam } from "./team-groups";
import type { TeamViewEntry } from "./types";
import { useGrowth, type Phase } from "./use-growth";

export type TeamViewProps = {
  /** The members: the view never reads a team, a page or the gateway. */
  entries: readonly TeamViewEntry[];
  /** The view's name for a screen reader ("Research team"). */
  label: string;
  /** The project the members are checked against, for the words of a warning; null when they are not. */
  projectName?: string | null;
  /** A press on a member: given, the view is interactive and the press is the member's action; not given, it is read only and a press shows the member's popup. */
  onOpen?: (agentId: string) => void;
  /**
   * Classes for the scroll area, which sizes the view: a cap (`max-h-[36rem]`) where the view sits in a page, or the
   * box it fills (`h-full`) in a tab. A team that fits never scrolls; one that does not moves inside it, with the
   * app's overlay bar.
   */
  scrollClassName?: string;
  /** Classes for the frame, the box the scroll area and its bar fill. */
  className?: string;
};

/**
 * A team drawn as managers and workers (private-repo/1p/plans/teams/PLAN.md, "Showing a team"): the managers
 * above a dividing line and the workers below it, stacked in groups by role, so even a team of fifty fits a panel
 * with no scrolling, with a scroll area kept for the one that does not. A team has no reporting lines and needs no
 * manager: with none the workers stand alone, with no line and nothing said. A member added while the view is open
 * grows in and a removed one leaves (`useGrowth`); a view first drawn is settled. The Teams page, a tab beside the
 * chat and the chat itself all draw this one, from data.
 */
export function TeamView({ entries, label, projectName = null, onOpen, scrollClassName, className }: TeamViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const grown = useGrowth(entries, (entry) => entry.agentId);
  const phases = new Map<string, Phase>(grown.map((g) => [g.key, g.phase]));
  const { managers, groups } = groupTeam(grown.map((g) => g.item));

  const toggle = (group: string) =>
    setOpened((current) => {
      const next = new Set(current);
      if (!next.delete(group)) next.add(group);
      return next;
    });

  return (
    <NamePopupGroup>
      <div className={cn("relative min-h-0 min-w-0", className)}>
        {/* The scroller paints the surface's own tone, so its text keeps ClearType (ui-performance, "Scrollers"). */}
        <div ref={scrollRef} className={cn("scrollbar-none overflow-y-auto overscroll-contain bg-card", scrollClassName)}>
          <section aria-label={label} data-team-view className="flex flex-col gap-3 p-1">
            {managers.length > 0 ? (
              <ul aria-label="Managers" className="flex flex-wrap justify-center gap-1">
                {managers.map((entry) => (
                  <li key={entry.agentId}>
                    <MemberTile entry={entry} phase={phases.get(entry.agentId) ?? "settled"} projectName={projectName} onOpen={onOpen} />
                  </li>
                ))}
              </ul>
            ) : null}
            {managers.length > 0 && groups.length > 0 ? <LabelledDivider label="Workers" data-team-view-divider="" /> : null}
            {groups.length > 0 ? (
              <ul aria-label="Workers" className="flex flex-wrap items-start justify-center gap-1">
                {groups.map((group) => (
                  <RoleGroupStack
                    key={group.label}
                    group={group}
                    open={opened.has(group.label)}
                    onToggle={() => toggle(group.label)}
                    phases={phases}
                    projectName={projectName}
                    onOpenMember={onOpen}
                  />
                ))}
              </ul>
            ) : null}
          </section>
        </div>
        <OverlayScrollbar scrollRef={scrollRef} axis="y" />
      </div>
    </NamePopupGroup>
  );
}
