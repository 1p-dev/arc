import { formatRelativeInstant } from "@/lib/duration";

/**
 * The router refused its management key (T-1209): Arc stops sending it so the router does not lock this address out,
 * which pauses usage, sync and naming, never chat, since chat goes out with the client key.
 */
export function managementHeldSentence(until: number, now: number): string {
  const rel = until > now ? formatRelativeInstant(until, now, { midSentence: true }) : "just now";
  // "in 20 minutes" reads "for 20 minutes"; "today at 23:13" reads "until today at 23:13" (cooldown-copy.ts does the same).
  const timing = rel === "just now" ? "for a moment more" : rel.startsWith("in ") ? `for ${rel.slice(3)}` : `until ${rel}`;
  return `The router refused the management key, so Arc stops sending it: usage, sync and naming are paused ${timing}. Chat through these accounts carries on. Link the right key under Settings to read again.`;
}
