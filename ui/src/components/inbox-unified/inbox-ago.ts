/** A row's age in its fixed slot: "4m", "2h", "3d" (the approved mockups). */
export function agoLabel(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}
