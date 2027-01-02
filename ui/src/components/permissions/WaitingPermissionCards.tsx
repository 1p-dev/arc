import { ChevronRight, Hourglass } from "lucide-react";
import { memo, useState } from "react";
import { noticeClassName } from "@/components/ui/notice";
import { permissionRequestCardData, type PermissionRequestSummary } from "@/gateway/permissionRequests";
import { cn } from "@/lib/utils";
import { PermissionRequestNoticeCard } from "./PermissionRequestCard";

/** Waiting permission cards anchored above the composer: oldest open, any others as one-line "Also waiting" rows. */
export const WaitingPermissionCards = memo(function WaitingPermissionCards({
  waiting,
  onResolved,
  flat = false,
}: {
  waiting: readonly PermissionRequestSummary[];
  onResolved?: (id: string, status: "approved" | "denied") => void;
  flat?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if (waiting.length === 0) return null;

  const active = (selectedId ? waiting.find((item) => item.id === selectedId) : undefined) ?? waiting[0];
  const folded = waiting.filter((item) => item.id !== active.id);
  const slotClass = cn(
    "relative z-[45] space-y-1.5 pb-2 group-has-[[data-agent-strip-visible]]/above-composer:pt-5 sm:group-has-[[data-agent-strip-visible]]/above-composer:pt-4",
    flat && "px-3",
  );
  const rowClass = cn(
    noticeClassName({ thread: false }, false),
    "flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-accent/50",
  );

  return (
    <div data-waiting-permission-cards className={slotClass}>
      <div key={active.id} data-waiting-permission={active.id}>
        <PermissionRequestNoticeCard system={{ data: permissionRequestCardData(active) }} pinned onResolved={onResolved} />
      </div>
      {folded.map((item) => (
        <button key={item.id} type="button" data-waiting-permission-folded={item.id} onClick={() => setSelectedId(item.id)} className={rowClass}>
          <Hourglass aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">
            <span className="font-medium text-foreground">Also waiting:</span>{" "}
            <span className="text-muted-foreground">{item.question}</span>
          </span>
          <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </button>
      ))}
    </div>
  );
});
