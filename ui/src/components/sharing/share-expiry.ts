/** A share's expiry, chosen in days; null is No expiry. The runtime owns the instant (A20). */
export const SHARE_EXPIRY_CHOICES: ReadonlyArray<{ days: number | null; label: string }> = [
  { days: 1, label: "1 day" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: null, label: "No expiry" },
];

/** The select value of a choice. */
export function expiryKey(days: number | null): string {
  return days === null ? "none" : String(days);
}

/** An existing share's expiry as the nearest choice at or above what is left, for its field. */
export function expiryChoiceFor(expiresAt: number | null, now: number): number | null {
  if (expiresAt === null) return null;
  const left = Math.max(0, (expiresAt - now) / 86_400_000);
  const fitted = SHARE_EXPIRY_CHOICES.find((choice) => choice.days !== null && left <= choice.days);
  return fitted?.days ?? 30;
}
