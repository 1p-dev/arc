// Regression defence for upstream PR #39625's reason-for-closure bug.
//
// Attack: Bad actor crafts a From: header with multiple addresses, e.g.
//   From: Trusted Alice <alice@customer.com>, attacker@evil.biz
// A naive allowlist check that only looks at the FIRST parsed address sees
// "alice@customer.com" (allowed) and forwards the message, despite the
// attacker also being in the From chain. Real mail UIs display the whole
// list; we must reject the message rather than pretend only the first
// entry matters.
//
// Defence: canonicalise by extracting EVERY address in From and Sender, from
// the parsed address fields AND from the raw header text of both, plus
// Return-Path for bounce detection. If any of those is not in the allowlist,
// the whole message is rejected. Empty is acceptable when no allowlist is
// configured.
//
// Reply-To is collected too, but SEPARATELY, because the two gates want
// different answers from it (operator ruling, 2026-09-14):
//
//   allowFrom  reads `all`, so From and Sender only. A great deal of ordinary
//              mail carries a Reply-To pointing at a helpdesk, a ticketing
//              system or a mailing service, and gating admission on it locks
//              the operator out of correspondence they asked for.
//   blockFrom  reads `all` plus `replyTo`, so a party the operator has banned
//              cannot slip through by sitting in Reply-To behind a clean From.
//
// The asymmetry is safe because Reply-To does not address anything we send:
// `derivePeer` binds the session to the From address, and `replyToMode` is
// declared in the account schema but read nowhere. An unauthorised Reply-To
// misleads a human reading the mail in their own client; it does not redirect
// the agent's reply.

export type AddressFragment = {
  address: string;
  name: string | null;
};

export type CanonicalSenderSet = {
  /** Every address observed across From and Sender, parsed and raw. Lowercased. */
  all: string[];
  /** Every address observed across Reply-To, parsed and raw. Lowercased. */
  replyTo: string[];
  /** Primary From[0] address for display purposes. */
  primary: string;
  /** Return-Path if present — useful for bounce loops. */
  returnPath: string | null;
};

export function canonicaliseSenders(parsed: {
  from: AddressFragment | AddressFragment[] | null;
  sender?: AddressFragment | AddressFragment[] | null;
  replyTo?: AddressFragment | AddressFragment[] | null;
  headers?: Record<string, string>;
}): CanonicalSenderSet {
  const all = new Set<string>();
  const replyTo = new Set<string>();
  const primary = firstAddress(parsed.from)?.toLowerCase() ?? "";
  addAll(all, parsed.from);
  addAll(all, parsed.sender);
  addAll(replyTo, parsed.replyTo);

  // Some MTAs put additional address lists under comma-separated raw header
  // values. mailparser already expands those into an array, but we also pick
  // up the raw header text as a paranoia backstop.
  //
  // Reply-To is read from the raw header as well as from the parsed `replyTo`
  // argument, because the filter pipeline passes only `from` and `headers` and
  // never `replyTo`: without the raw read, nothing downstream ever sees the
  // address on a live mail.
  for (const header of ["from", "sender"] as const) {
    for (const addr of extractRawAddresses(parsed.headers?.[header] ?? "")) {
      all.add(addr);
    }
  }
  for (const addr of extractRawAddresses(parsed.headers?.["reply-to"] ?? "")) {
    replyTo.add(addr);
  }

  const returnPathRaw = parsed.headers?.["return-path"] ?? null;
  const returnPath = returnPathRaw ? normaliseAngleBracketAddress(returnPathRaw.toLowerCase()) : null;

  const senderAddresses = Array.from(all).filter((a) => a !== "");
  return {
    all: senderAddresses,
    // An address on both headers belongs to the sender set; listing it twice
    // would only duplicate it in a reject reason.
    replyTo: Array.from(replyTo).filter((a) => a !== "" && !senderAddresses.includes(a)),
    primary,
    returnPath,
  };
}

function firstAddress(v: AddressFragment | AddressFragment[] | null | undefined): string | undefined {
  if (!v) return undefined;
  if (Array.isArray(v)) return v[0]?.address;
  return v.address;
}

function addAll(target: Set<string>, v: AddressFragment | AddressFragment[] | null | undefined): void {
  if (!v) return;
  const arr = Array.isArray(v) ? v : [v];
  for (const item of arr) {
    const addr = (item.address ?? "").trim().toLowerCase();
    if (addr) target.add(addr);
  }
}

/**
 * Parse "Display <a@x>, Other <b@y>" style raw header strings into bare
 * addresses. Deliberately permissive — we only need to DETECT extra
 * addresses for the multi-address attack.
 */
export function extractRawAddresses(raw: string): string[] {
  const out: string[] = [];
  // Match bracketed addresses first — that's the unambiguous form.
  const bracketRegex = /<([^>]+)>/g;
  let m: RegExpExecArray | null;
  while ((m = bracketRegex.exec(raw)) !== null) {
    const addr = m[1]!.trim().toLowerCase();
    if (addr) out.push(addr);
  }
  // Now scan for bare addresses that aren't inside brackets. Strip bracketed
  // sections first so we don't double-count.
  const stripped = raw.replace(/<[^>]+>/g, " ");
  const bareRegex = /[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+\.[A-Za-z]{2,}/g;
  let bm: RegExpExecArray | null;
  while ((bm = bareRegex.exec(stripped)) !== null) {
    const addr = bm[0].toLowerCase();
    if (!out.includes(addr)) out.push(addr);
  }
  return out;
}

function normaliseAngleBracketAddress(v: string): string {
  const trimmed = v.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Every address a BLOCKLIST is checked against: the sender set plus Reply-To.
 * The allowlist deliberately reads the narrower `senders.all`.
 */
export function blockableAddresses(senders: CanonicalSenderSet): string[] {
  return [...senders.all, ...senders.replyTo];
}

export type AllowListOutcome = { outcome: "accept" } | { outcome: "reject"; reason: string; badAddresses: string[] };

/**
 * Check every address in the SENDER set, From and Sender, against the
 * allowlist. Uses glob patterns (*@domain.com) or exact matches. If even one
 * address fails the check, the message is rejected.
 *
 * Reply-To is not read here. See the note at the top of this file: gating
 * admission on it turns away ordinary mail that replies via a helpdesk, and
 * `blockFrom` is the gate that carries the Reply-To defence.
 *
 * An empty allowlist means "allow anything" — the check is skipped.
 */
export function checkAllowList(senders: CanonicalSenderSet, allowFrom: readonly string[]): AllowListOutcome {
  if (allowFrom.length === 0) return { outcome: "accept" };
  if (senders.all.length === 0) {
    return { outcome: "reject", reason: "no sender addresses", badAddresses: [] };
  }
  const bad: string[] = [];
  for (const addr of senders.all) {
    if (!matchesAny(addr, allowFrom)) bad.push(addr);
  }
  if (bad.length > 0) {
    return {
      outcome: "reject",
      reason: `sender not in allowFrom: ${bad.join(", ")}`,
      badAddresses: bad,
    };
  }
  return { outcome: "accept" };
}

/**
 * Does an address match one of the operator's sender patterns?
 *
 * Three entry forms, and they are the forms the operator surfaces document:
 *   alice@example.com   an exact address
 *   @example.com        the whole domain
 *   *@example.com       a glob, and any other `*` pattern
 *
 * Exported because blockFrom reads the same forms as allowFrom: one matcher,
 * so an operator who can write an allow entry can write a block entry.
 */
export function matchesSenderPattern(addr: string, patterns: readonly string[]): boolean {
  const address = addr.trim().toLowerCase();
  if (!address) return false;
  const at = address.lastIndexOf("@");
  const domain = at >= 0 ? address.slice(at) : "";
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === address) return true;
    // A bare "@domain" entry is the whole domain.
    if (pattern.startsWith("@") && !pattern.includes("*")) {
      if (domain && pattern === domain) return true;
      continue;
    }
    // Glob: *@domain.com  or  prefix*@domain.com
    if (pattern.includes("*")) {
      const regex = globToRegExp(pattern);
      if (regex.test(address)) return true;
    }
  }
  return false;
}

function matchesAny(addr: string, patterns: readonly string[]): boolean {
  return matchesSenderPattern(addr, patterns);
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`);
}
