/**
 * What the Restore page says where a full restore stopped and this instance would refuse another one.
 *
 * Two instances that run with the same accounts can sign each other out. So the way to a new Arc always stops this one
 * before the backup is restored there, and while the restore holds items switched off, the choice between the two ways
 * comes before Go live.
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

/**
 * The way to the whole backup, in the order that is safe: an empty Arc shares no accounts, so it is set up first, and
 * this one may hold the only copy of the file, or have to stop before the old one runs again to give a code.
 */
function wayToNewArc({ pulled, encrypted }: Way): string {
  const way = pulled
    ? "set up a new, empty Arc and stop this one. Then get a new code from the old Arc, starting it again if you stopped it, and use the code on the new one."
    : `set up a new, empty Arc. ${
        encrypted
          ? "Copy the backup file and its passphrase or unlock code off this Arc if they're only here"
          : "Copy the backup file off this Arc if it's only here"
      }, stop this Arc, then restore the backup on the new one.`;
  return `${way} You may have to sign in to some accounts again.`;
}

/** Above the Go live panel, while items are switched off. Keeping this Arc comes first only where most of the backup is here. */
export function StoppedRestoreChoice({ left, ...from }: { left: StoppedRestoreLeft } & Way) {
  const keep = (
    <li key="keep">
      <span className="font-medium text-foreground">Keep this Arc:</span> stop the old one, then press Go live below. What didn't come across stays missing.
    </li>
  );
  const everything = (
    <li key="everything">
      <span className="font-medium text-foreground">Get everything:</span> {wayToNewArc(from)}
    </li>
  );
  return (
    <div className="space-y-2 text-muted-foreground">
      <p>{HERE[left]} You can:</p>
      <ul className="space-y-2" aria-label="What you can do">
        {left === "most" ? [keep, everything] : [everything, keep]}
      </ul>
    </div>
  );
}

/** In place of Start over, where nothing waits for Go live. `live`: Go live was pressed here. */
export function StoppedRestoreWay({ left, live, ...from }: { left: StoppedRestoreLeft; live: boolean } & Way) {
  const words = wayToNewArc(from);
  const way = left === "most" ? `To get all of it: ${words}` : `${words[0].toUpperCase()}${words.slice(1)}`;
  return (
    <p className="text-muted-foreground">
      {`${HERE[left]} ${way}${live ? " What was done on this Arc since it went live won't be on the new one." : ""}`}
    </p>
  );
}
