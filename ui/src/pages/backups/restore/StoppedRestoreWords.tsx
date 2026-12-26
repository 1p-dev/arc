/**
 * What the Restore page says where a full restore stopped and this instance would refuse another one.
 *
 * Two instances that run with the same accounts can sign each other out. So going back to the old Arc always stops this
 * one first, and while the restore holds items switched off, the choices come before Go live. Nothing here tells the
 * operator to delete either Arc. These words change back when a new Arc takes a full backup again.
 */
import type { StoppedRestoreLeft } from "@/gateway/backupApi";

const HERE: Record<StoppedRestoreLeft, string> = {
  items: "This Arc already has items from the stopped restore, so it can't take the whole backup again.",
  most: "Most of the backup is in place, but this Arc can't take the whole backup again.",
  unknown: "This Arc isn't empty any more, so it can't take the whole backup again.",
};

/** How the backup came here, and whether it needs a passphrase (an agent that makes one calls it the unlock code). */
interface Way {
  pulled: boolean;
  encrypted: boolean;
}

const GO_BACK_TAIL =
  "then start the old one again if you stopped it. It still has everything, so don't delete it. You may have to sign in to some accounts again.";

/** What to say when the old Arc is gone or only the backup file is left. Reverts when a new Arc takes a full backup again. */
function fallbackParts({ pulled, encrypted }: Way): { lead: string; body: string } {
  if (pulled) {
    return {
      lead: "If the old Arc is gone",
      body: "don't delete this one, and write to support. In this version a new Arc may refuse the whole backup.",
    };
  }
  const keep = encrypted ? "it and its passphrase or unlock code" : "it";
  return {
    lead: "If only the backup file is left",
    body: `keep ${keep} somewhere outside this Arc, don't delete this Arc, and write to support. In this version a new Arc may refuse the whole backup.`,
  };
}

/** Above the Go live panel, while items are switched off. Keeping this Arc comes first only where most of the backup is here. */
export function StoppedRestoreChoice({ left, ...from }: { left: StoppedRestoreLeft } & Way) {
  const fallback = fallbackParts(from);
  const keep = (
    <li key="keep">
      <span className="font-medium text-foreground">Keep this Arc:</span> stop the old one, then press Go live below. What didn't come across stays missing.
    </li>
  );
  const goBack = (
    <li key="go-back">
      <span className="font-medium text-foreground">Go back to the old Arc:</span> stop this one, {GO_BACK_TAIL}
    </li>
  );
  const onlyLeft = (
    <li key="only-left">
      <span className="font-medium text-foreground">{fallback.lead}:</span> {fallback.body}
    </li>
  );
  return (
    <div className="space-y-2 text-muted-foreground">
      <p>{HERE[left]} You can:</p>
      <ul className="space-y-2" aria-label="What you can do">
        {left === "most" ? [keep, goBack, onlyLeft] : [goBack, keep, onlyLeft]}
      </ul>
    </div>
  );
}

/** In place of Start over, where nothing waits for Go live. `live`: Go live was pressed here. */
export function StoppedRestoreWay({ left, live, ...from }: { left: StoppedRestoreLeft; live: boolean } & Way) {
  const fallback = fallbackParts(from);
  const goBack = live
    ? "To go back to the old Arc, stop this one, then start the old one again if you stopped it. It still has everything from before, but not what was done on this Arc since it went live, so don't delete either of them. You may have to sign in to some accounts again."
    : `To go on with everything, stop this Arc, ${GO_BACK_TAIL}`;
  return (
    <p className="text-muted-foreground">
      {`${HERE[left]} ${goBack} ${fallback.lead}, ${fallback.body}`}
    </p>
  );
}
