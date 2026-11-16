// Pure formatting helpers and secret masking shared across the thread UI.

/** Format a Date to a human-readable time string, relative to `now`
 *  (pass a ticking value to keep "Nm ago" labels live; defaults to the
 *  current instant for one-off calls). */
export function formatMessageTime(date: Date, now: Date = new Date()): string {
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60_000);

  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  return formatClockTime(date, now);
}

/** The time of day, with the date when it is not today's: for a moment that
 *  is a fact about the past (when a response was interrupted), where "3m ago"
 *  would need a tick to stay true. */
export function formatClockTime(date: Date, now: Date = new Date()): string {
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();
  if (sameDay) return time;
  const dateStr = date.toLocaleDateString([], { day: "numeric", month: "short" });
  return `${time} (${dateStr})`;
}

export function formatModelLabel(raw: string, full?: boolean): string {
  // Strip provider prefix (everything up to and including the last slash)
  let m = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  if (!full) {
    // Strip "claude-" prefix for short form
    m = m.replace(/^claude-/i, "");
  }
  // Strip date suffixes like -20251001
  m = m.replace(/-\d{8}$/, "");
  // Replace hyphens with dots between version numbers (e.g. "4-6" -> "4.6")
  m = m.replace(/(\d+)-(\d+)/g, "$1.$2");
  // Replace remaining hyphens with spaces
  m = m.replace(/-/g, " ");
  return m;
}

/** Format a token count to a compact string (e.g. 1234 -> "1.2k", 56 -> "56"). */
export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

// Defence-in-depth masking for accidental secrets in legacy or external output.
// Native vault references and brokered use should never put values in the UI.

const SECRET_PATTERNS = [
  /\b(sk-[a-zA-Z0-9]{20,})\b/g,                        // OpenAI-style sk-...
  /\b(pk-[a-zA-Z0-9]{20,})\b/g,                        // pk-...
  /\b(ghp_[a-zA-Z0-9]{36,})\b/g,                       // GitHub PAT
  /\b(gho_[a-zA-Z0-9]{36,})\b/g,                       // GitHub OAuth
  /\b(glpat-[a-zA-Z0-9\-_]{20,})\b/g,                  // GitLab PAT
  /\b(xox[bpsa]-[a-zA-Z0-9-]{10,})\b/g,                // Slack tokens
  /\b(Bearer\s+[a-zA-Z0-9\-_.]{20,})\b/g,              // Bearer tokens
  /\b(vault:[a-f0-9-]{36})\b/g,                        // Vault tokens
  /\b([A-Z0-9]{6,}-[A-Z0-9]{6,}-[A-Z0-9]{6,}-[A-Z0-9]{6,})\b/g, // XXXX-XXXX-XXXX-XXXX keys
  /\b([a-zA-Z0-9]{32,})\b/g,                           // 32+ char hex/alnum (generic API keys)
];

export function maskSecrets(text: string): string {
  let masked = text;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    masked = masked.replace(pattern, (match) => (match.length < 20 ? "******" : match));
  }
  return masked;
}
