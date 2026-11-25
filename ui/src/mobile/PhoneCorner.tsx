import OperatorInbox from "@/components/OperatorInbox";
import { setCornerPageSlot } from "@/components/shell/corner-page-slot";
import { usePhoneBellStatus } from "./usePhoneBellStatus";

/**
 * The status corner on a phone (private-repo/1p/plans/mobile-shell/, section 04; Frank, 2026-11-15): the bell
 * alone, at the right of the top row, on every page that has a corner. The readouts the desktop shows beside it are
 * rows in the bell's sheet under the notifications (usePhoneBellStatus), one press away, and a readout's alert turns
 * the bell red. Nothing here measures the row: with the Menu's icon, a chat's two controls or the assistant, and the
 * bell, the top row holds at most four controls at 320px.
 */
export function PhoneCorner({ activeJobs, scheduledTasks }: { activeJobs: number; scheduledTasks: number }) {
  const { status, overlays } = usePhoneBellStatus({ activeJobs, scheduledTasks });
  return (
    <div data-shell-corner-root data-shell-corner-mode="bell" className="pointer-events-auto flex items-center gap-2">
      {/* The page's own control, if it has one (corner-page-slot.ts): an app page's menu. */}
      <div ref={setCornerPageSlot} data-shell-corner-page-slot className="contents" />
      <OperatorInbox status={status} />
      {overlays}
    </div>
  );
}
