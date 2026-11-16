import { ShieldAlert } from "lucide-react";
import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";

import { SECTION_LIST_CLASS, SectionCount, SubsectionHeader } from "@/components/SectionHeader";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  clearEngramCooldown,
  reenableEngram,
  resumeEngramMemorySpace,
  type EngramCoordinatorSnapshot,
  type EngramMemorySpaceSnapshot,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import { useRerenderAt } from "@/hooks/useRerenderAt";
import {
  formatEngramPauseDetail,
  formatEngramTime,
  isEngramMemorySpacePaused,
  nextEngramPauseDeadline,
} from "@/lib/engram-format";
import { cn } from "@/lib/utils";
import { ENGRAM_ACTION_BUTTON_CLASS, ENGRAM_NAME_LINK_CLASS, ENGRAM_ROW_CLASS } from "./engram-classes";
import { EngramPausedBadge, EngramSection } from "./EngramPrimitives";
import { SettingRow } from "./EngramSettingRows";

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

const ROW_BUTTON_CLASS = cn(ENGRAM_ACTION_BUTTON_CLASS, "w-full sm:w-auto");

/**
 * Settings' Safety circuit: the failures in a row against the seven that lock
 * Engram, the 24-hour cooldown, re-enabling a locked Engram, and every Memory
 * Space paused on its own. Each recovery is the operator's alone and asks first.
 */
export function EngramSafetySection({
  snapshot,
  refresh,
}: {
  snapshot: EngramCoordinatorSnapshot;
  refresh: () => void;
}) {
  const gateway = useGateway();
  const pausedHeadingId = useId();
  const [working, setWorking] = useState<"cooldown" | "reenable" | `resume:${string}` | null>(null);
  const { settings } = snapshot;
  const cooldownActive = settings.cooldownUntil !== null && settings.cooldownUntil > Date.now();
  const circuitDisabled = settings.circuitDisabledAt !== null;
  const pausedSpaces = snapshot.memorySpaces.items.filter((space) => isEngramMemorySpacePaused(space));
  useRerenderAt(
    nextEngramPauseDeadline([
      ...snapshot.memorySpaces.items,
      { cooldownUntil: settings.cooldownUntil, parkSignature: null, consecutiveParks: 0 },
    ]),
  );

  const resumeSpace = async (space: EngramMemorySpaceSnapshot) => {
    const name = space.title || space.slug;
    setWorking(`resume:${space.slug}`);
    try {
      await resumeEngramMemorySpace(gateway, space.slug);
      toast.success(
        cooldownActive
          ? `${name} is no longer paused on its own. Engram's safety cooldown still applies to every Memory Space.`
          : `${name} is no longer paused. It can sleep again at its next eligible check.`,
      );
      refresh();
    } catch (reason) {
      toast.error(`Could not resume ${name}: ${errorMessage(reason)}`, { duration: Infinity });
    } finally {
      setWorking(null);
    }
  };

  const clearCooldown = async () => {
    setWorking("cooldown");
    try {
      await clearEngramCooldown(gateway);
      toast.success("Engram safety cooldown cleared. The next run remains probationary.");
      refresh();
    } catch (reason) {
      toast.error(`Could not clear the cooldown: ${errorMessage(reason)}`, { duration: Infinity });
    } finally {
      setWorking(null);
    }
  };

  const reenable = async () => {
    setWorking("reenable");
    try {
      await reenableEngram(gateway);
      toast.success(
        "Engram re-enabled. The circuit and failure streak were reset; the next run will start alone as probation.",
      );
      refresh();
    } catch (reason) {
      toast.error(`Could not re-enable Engram: ${errorMessage(reason)}`, { duration: Infinity });
    } finally {
      setWorking(null);
    }
  };

  return (
    <EngramSection
      title="Safety circuit"
      description="What stops Engram when runs fail, and the recovery only you can do. Each asks first."
    >
      <div className="space-y-8">
        <div className={SECTION_LIST_CLASS}>
          <SettingRow
            label={<p className="text-sm font-medium text-foreground">Failures in a row</p>}
            description={
              <>
                Seven in a row lock Engram. Only a verified success from a later probation run resets the count.
                {settings.lastFailureAt !== null ? (
                  <span className="mt-1 block break-words text-destructive">
                    Last failure {formatEngramTime(settings.lastFailureAt)}:{" "}
                    {settings.lastFailureReason ?? "No reason was recorded."}
                  </span>
                ) : null}
              </>
            }
            control={
              <span className="shrink-0 text-2xl font-semibold tabular-nums text-foreground">
                {settings.consecutiveFailures}/7
              </span>
            }
          />
          <SettingRow
            label={<p className="text-sm font-medium text-foreground">24-hour safety cooldown</p>}
            description={
              cooldownActive
                ? `New starts wait until ${formatEngramTime(settings.cooldownUntil)}.`
                : "No safety cooldown is on."
            }
            control={
              cooldownActive ? (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button type="button" size="sm" variant="outline" className={ROW_BUTTON_CLASS} disabled={working !== null}>
                      Clear cooldown
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Clear the safety cooldown?</AlertDialogTitle>
                      <AlertDialogDescription>
                        This resets the failure streak and allows one probationary run to start early.
                        That run starts alone, and another unverified run will stop Engram again. It
                        also lifts every Memory Space that is paused on its own.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep cooldown</AlertDialogCancel>
                      <AlertDialogAction onClick={() => void clearCooldown()}>
                        Clear cooldown
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              ) : null
            }
          />
          {circuitDisabled ? (
            <SettingRow
              label={
                <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <ShieldAlert aria-hidden="true" className="h-4 w-4 text-destructive" />
                  Engram is safety-locked
                </p>
              }
              description="Re-enable only after reviewing the seven failed runs and fixing their shared cause. This resets the circuit and the count; the next run starts alone as probation."
              control={
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button type="button" size="sm" variant="destructive" className={ROW_BUTTON_CLASS} disabled={working !== null}>
                      Re-enable Engram
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Re-enable Engram?</AlertDialogTitle>
                      <AlertDialogDescription>
                        The coordinator was disabled after seven consecutive failed runs. Re-enabling
                        resets the circuit and failure streak, then permits one probationary run to
                        start alone.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep disabled</AlertDialogCancel>
                      <AlertDialogAction onClick={() => void reenable()}>
                        Re-enable Engram
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              }
            />
          ) : null}
        </div>

        <section aria-labelledby={pausedHeadingId} className="space-y-3">
          <SubsectionHeader
            headingId={pausedHeadingId}
            title="Paused Memory Spaces"
            note={pausedSpaces.length > 0 ? <SectionCount value={pausedSpaces.length} label="paused" /> : undefined}
            description={
              pausedSpaces.length === 0
                ? "No Memory Space is paused on its own."
                : "Each of these failed on its own and waits alone while the others keep sleeping. Four failing the same way, or six in all within two days, pause every Memory Space."
            }
          />
          {pausedSpaces.length > 0 ? (
            <ul aria-label="Paused Memory Spaces" className={SECTION_LIST_CLASS}>
              {pausedSpaces.map((space) => {
                const name = space.title || space.slug;
                return (
                  <li
                    key={space.slug}
                    className={cn(ENGRAM_ROW_CLASS, "grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center")}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Link to={`/manage/memories/${encodeURIComponent(space.slug)}`} className={ENGRAM_NAME_LINK_CLASS}>
                          {name}
                        </Link>
                        <EngramPausedBadge until={space.cooldownUntil!} />
                      </div>
                      <p className="break-words text-xs text-muted-foreground">{formatEngramPauseDetail(space, { withDeadline: false })}</p>
                    </div>
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={ROW_BUTTON_CLASS}
                          disabled={working !== null}
                          aria-label={`Resume ${name} now`}
                        >
                          Resume now
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Resume {name} now?</AlertDialogTitle>
                          <AlertDialogDescription>
                            It can sleep again at its next eligible check, and it no longer
                            counts towards pausing every Memory Space. If the cause is still
                            there, it will pause itself again.
                            {cooldownActive
                              ? " Engram's safety cooldown still applies until it is cleared."
                              : ""}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Keep paused</AlertDialogCancel>
                          <AlertDialogAction onClick={() => void resumeSpace(space)}>
                            Resume now
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      </div>
    </EngramSection>
  );
}
