/**
 * Which platform version this browser has closed the upgrade notice for. One
 * value, the target's name: closing hides the notice for that exact version,
 * and a newer one differs from it, so it shows again without anything having
 * to be cleared.
 *
 * Every read and write is best effort. Storage that throws (a private window,
 * blocked site data) reads as "nothing closed", so the notice still shows, and
 * a close that cannot be written still hides it for the rest of the visit.
 */
export const UPGRADE_NOTICE_DISMISSED_VERSION_KEY = "player-one:platform-upgrade:dismissed-version";

export function readDismissedUpgradeVersion(): string | null {
  try {
    return window.localStorage.getItem(UPGRADE_NOTICE_DISMISSED_VERSION_KEY);
  } catch {
    return null;
  }
}

export function writeDismissedUpgradeVersion(version: string): void {
  try {
    window.localStorage.setItem(UPGRADE_NOTICE_DISMISSED_VERSION_KEY, version);
  } catch {
    /* not remembered past this visit */
  }
}
