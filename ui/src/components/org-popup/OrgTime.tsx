import { humanDateTime, humanStamp, humanTime } from "@/lib/human-time";

/**
 * A moment in the pop-up as a person says it ("5 min ago", "today 14:21"), in the viewer's own time, with the exact
 * moment on hover (`human-time.ts`). Nothing at all for no moment.
 */
export function OrgTime({ at, now, className }: { at: number | null | undefined; now: number; className?: string }) {
  const words = humanTime(at, now);
  if (!words) return null;
  return (
    <time dateTime={humanDateTime(at)} title={humanStamp(at)} className={className}>
      {words}
    </time>
  );
}
