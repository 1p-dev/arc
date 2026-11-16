import { MemoryStick, Play } from "lucide-react";
import { Link } from "react-router-dom";

import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { EngramMemorySpaceSnapshot } from "@/gateway/engramCoordinatorApi";
import {
  asEngramSentence,
  formatEngramInterval,
  formatEngramMemoryFaultGuidance,
  formatEngramPauseDetail,
  formatEngramRelative,
  isEngramMemorySpacePaused,
} from "@/lib/engram-format";
import { cn } from "@/lib/utils";
import {
  ENGRAM_ACTION_BUTTON_CLASS,
  ENGRAM_META_CLASS,
  ENGRAM_NAME_LINK_CLASS,
  ENGRAM_ROW_CLASS,
  ENGRAM_WARNING_TEXT_CLASS,
} from "./engram-classes";
import { EngramBadge, EngramPausedBadge, EngramSection, EngramStateBadge, MemorySpacesCount } from "./EngramPrimitives";

/**
 * Every Memory Space Engram looks after: its state, when it sleeps and last
 * slept, a pause or a fault in its own words, and Queue now, which is off
 * while Engram cannot start runs, the space is off, paused or already queued.
 */
export function EngramSpacesSection({
  spaces,
  total,
  canQueue,
  busy,
  onQueue,
}: {
  spaces: EngramMemorySpaceSnapshot[];
  total: number;
  canQueue: boolean;
  busy: string | null;
  onQueue: (slug: string) => void;
}) {
  return (
    <EngramSection
      title="Memory Spaces"
      description="Each Memory Space Engram looks after, and when it sleeps. Queue now asks for a run; it still waits for a free slot and Engram's safeguards."
      count={<MemorySpacesCount shown={spaces.length} total={total} />}
    >
      {spaces.length === 0 ? (
        <EmptyState
          icon={MemoryStick}
          title="No Memory Spaces yet"
          description="Engram sleeps Memory Spaces. Once one exists, it shows here with its schedule."
        />
      ) : (
        <div className={SECTION_LIST_CLASS}>
          {spaces.map((space) => {
            const paused = isEngramMemorySpacePaused(space);
            return (
              <article
                key={space.slug}
                data-engram-space={space.slug}
                className={cn(
                  ENGRAM_ROW_CLASS,
                  "grid gap-3 [content-visibility:auto] [contain-intrinsic-size:84px] sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center",
                )}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <Link to={`/manage/memories/${encodeURIComponent(space.slug)}`} className={ENGRAM_NAME_LINK_CLASS}>
                      {space.title || space.slug}
                    </Link>
                    {space.queueStatus ? <EngramStateBadge status={space.queueStatus} /> : null}
                    {paused ? <EngramPausedBadge until={space.cooldownUntil!} /> : null}
                    {!space.sleepEnabled ? <EngramBadge tone="neutral">Sleep off</EngramBadge> : null}
                  </div>
                  <p className={ENGRAM_META_CLASS}>
                    <span>
                      Sleeps at {space.thresholdFiles.toLocaleString()} files or every {formatEngramInterval(space.thresholdMinutes)}
                    </span>
                    <span>{space.lastSleepAt ? `Last slept ${formatEngramRelative(space.lastSleepAt)}` : "Never slept"}</span>
                    <span>{space.lastStartedAt ? `Last started ${formatEngramRelative(space.lastStartedAt)}` : "Never started"}</span>
                  </p>
                  {paused ? (
                    <p className={ENGRAM_WARNING_TEXT_CLASS}>
                      {formatEngramPauseDetail(space, { withDeadline: false })} Resume it early on Settings.
                    </p>
                  ) : null}
                  {space.faultAt ? (
                    <p className={cn(ENGRAM_WARNING_TEXT_CLASS, "line-clamp-2 break-words")}>
                      Last run failed: {asEngramSentence(space.faultReason ?? "No reason was recorded.")}{" "}
                      {formatEngramMemoryFaultGuidance(space)}
                    </p>
                  ) : null}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={cn(ENGRAM_ACTION_BUTTON_CLASS, "w-full sm:w-auto")}
                  onClick={() => onQueue(space.slug)}
                  disabled={!canQueue || !space.sleepEnabled || paused || space.queueStatus !== null || busy === space.slug}
                >
                  <Play aria-hidden="true" className="h-4 w-4" />
                  Queue now
                </Button>
              </article>
            );
          })}
        </div>
      )}
    </EngramSection>
  );
}
