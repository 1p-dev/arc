import type { EngramInventoryCheck } from "@/gateway/engramCoordinatorApi";

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** The next try's sentence start, "Next try at" or "Arc will try again at", with the viewer's local time. */
function nextTry(check: EngramInventoryCheck, lead: string, now: number): string | null {
  if (check.running) return "Arc is checking again now.";
  // The runtime sends no event when a time passes, so a past one is no promise any more.
  if (check.nextTryAt === null || check.nextTryAt <= now) return null;
  return `${lead} ${clock.format(check.nextTryAt)}.`;
}

/**
 * What the dashboard card and the Engram page say while a failed Memory Space check pauses sleep. The words were
 * agreed with the operator's lead: a check that was only slow does not read as Engram being unavailable.
 */
export function engramCheckWords(check: EngramInventoryCheck, now = Date.now()): { title: string; text: string } {
  const slow = check.state === "slow";
  // None is set while the operator has the scan paused, say. One whose time has passed was: Arc still tries then.
  const planned = check.running || check.nextTryAt !== null;
  const sentences = slow
    ? [
        "Checking your Memory Spaces took too long.",
        nextTry(check, "Arc will try again at", now),
        "New memory sleep runs wait until the check succeeds.",
      ]
    : [
        planned ? "New memory sleep runs are paused, and Arc keeps trying." : "New memory sleep runs are paused.",
        nextTry(check, "Next try at", now),
      ];
  return {
    title: slow ? "Arc's memory check is running late" : "Arc can't check your Memory Spaces",
    text: [...sentences, "Memory search doesn't use this check."].filter(Boolean).join(" "),
  };
}
