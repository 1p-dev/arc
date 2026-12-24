import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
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
  cancelEngramQueueItem,
  triggerEngram,
  updateEngramCoordinatorSettings,
  type EngramCoordinatorSnapshot,
  type EngramQueueItem,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import { nextEngramPauseDeadline } from "@/lib/engram-format";
import { useRerenderAt } from "@/hooks/useRerenderAt";
import { cn } from "@/lib/utils";
import { ENGRAM_ACTION_BUTTON_CLASS } from "./engram-classes";
import { EngramCurrentWork } from "./EngramCurrentWork";
import { EngramPauseBanner } from "./EngramPrimitives";
import { EngramSpacesSection } from "./EngramSpacesSection";
import { EngramStatusSection } from "./EngramStatusSection";
import { useEngramQueue } from "./useEngramQueue";

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * The Overview tab: a pause when there is one, then Status, Current work and
 * Memory Spaces. `refreshSignal` is the page header's Refresh: each press
 * reads the queue again (the page reads the coordinator itself).
 */
export function EngramOverview({
  snapshot,
  refresh,
  refreshSignal = 0,
}: {
  snapshot: EngramCoordinatorSnapshot;
  refresh: () => void;
  refreshSignal?: number;
}) {
  const gateway = useGateway();
  const queue = useEngramQueue(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [resumingLowCapacity, setResumingLowCapacity] = useState(false);
  const refreshQueue = queue.refresh;

  useEffect(() => {
    if (refreshSignal > 0) refreshQueue();
  }, [refreshSignal, refreshQueue]);

  const orderedQueue = useMemo(
    () =>
      [...queue.items].sort((left, right) => {
        const rank = { running: 0, launching: 1, queued: 2 } as const;
        return (
          rank[left.status] - rank[right.status] ||
          right.priority - left.priority ||
          left.queuedAt - right.queuedAt
        );
      }),
    [queue.items],
  );
  const titles = useMemo(
    () => new Map(snapshot.memorySpaces.items.map((space) => [space.slug, space.title || space.slug])),
    [snapshot.memorySpaces.items],
  );

  const handleCancel = async (item: EngramQueueItem) => {
    setBusy(item.id);
    try {
      await cancelEngramQueueItem(gateway, item.id);
      toast.success(`Cancelled the queued run for ${item.slug}.`);
      queue.refresh();
      refresh();
    } catch (reason) {
      toast.error(`Could not cancel the run: ${message(reason)}`, { duration: Infinity });
    } finally {
      setBusy(null);
    }
  };

  const handleTrigger = async (slug: string) => {
    setBusy(slug);
    try {
      await triggerEngram(gateway, slug);
      toast.success(`Queued a sleep run for ${slug}.`);
      queue.refresh();
      refresh();
    } catch (reason) {
      toast.error(`Could not queue the run: ${message(reason)}`, { duration: Infinity });
    } finally {
      setBusy(null);
    }
  };

  const handleResumeDespiteLowCapacity = async () => {
    setResumingLowCapacity(true);
    try {
      await updateEngramCoordinatorSettings(gateway, { pauseOnLowCapacity: false });
      toast.success("Low-capacity pause switched off. Queued runs can start.");
      refresh();
    } catch (reason) {
      toast.error(`Could not resume Engram: ${message(reason)}`, { duration: Infinity });
    } finally {
      setResumingLowCapacity(false);
    }
  };

  const circuitDisabled = snapshot.settings.circuitDisabledAt !== null;
  const canQueue = snapshot.settings.enabled && !circuitDisabled;
  useRerenderAt(nextEngramPauseDeadline(snapshot.memorySpaces.items));
  useRerenderAt(snapshot.pause.check?.nextTryAt ?? null);
  const canOverrideLowCapacity =
    snapshot.pause.code === "low_capacity" && snapshot.settings.pauseOnLowCapacity;

  return (
    <div className="space-y-10">
      <EngramPauseBanner
        snapshot={snapshot}
        action={
          canOverrideLowCapacity ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={cn(ENGRAM_ACTION_BUTTON_CLASS, "w-full sm:w-auto")}
                  disabled={resumingLowCapacity}
                >
                  {resumingLowCapacity ? "Resuming…" : "Resume anyway"}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Resume Engram despite low model capacity?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This switches off the low-capacity safeguard for every Memory Space. Queued
                    runs may start immediately, use model capacity reserved for other work and
                    increase provider costs. The safeguard stays off until you switch it back on
                    in Engram Settings.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep paused</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void handleResumeDespiteLowCapacity()}>
                    Resume anyway
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : undefined
        }
      />
      <EngramStatusSection snapshot={snapshot} />
      <EngramCurrentWork
        items={orderedQueue}
        loading={queue.loading}
        error={queue.error}
        titles={titles}
        busy={busy}
        onCancel={(item) => void handleCancel(item)}
        onRetry={queue.refresh}
      />
      <EngramSpacesSection
        spaces={snapshot.memorySpaces.items}
        total={snapshot.memorySpaces.total}
        canQueue={canQueue}
        busy={busy}
        onQueue={(slug) => void handleTrigger(slug)}
      />
    </div>
  );
}
