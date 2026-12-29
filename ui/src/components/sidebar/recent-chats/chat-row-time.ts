const DAY_MS = 86_400_000;

/**
 * When a chat was last written in, as short as its row needs: the clock today, the weekday within the last week, else
 * the date. It counts calendar days, as the day headings do (`dateLabel`). A lead with nested chats can still stand under
 * a later day than its own time says: `groupByDay` files it by the newest of them.
 */
export function chatRowTime(at: number | null | undefined, now = Date.now()): string {
  if (!at) return "";
  const day = new Date(at);
  const today = new Date(now);
  const startOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  // Rounded, so a day that daylight saving makes 23 or 25 hours long still counts as one.
  const days = Math.round((startOf(today) - startOf(day)) / DAY_MS);
  if (days <= 0) return `${String(day.getHours()).padStart(2, "0")}:${String(day.getMinutes()).padStart(2, "0")}`;
  if (days < 7) return day.toLocaleDateString("en-US", { weekday: "short" });
  return day.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
