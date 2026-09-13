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
// Defence: canonicalise by extracting EVERY address in From + Sender +
// Reply-To (plus Return-Path for bounce detection), from the parsed address
// fields AND from the raw header text of each. If any address is not in the
// allowlist, the whole message is rejected. Empty is acceptable when no
// allowlist is configured.
//
// The same set is what `blockFrom` rejects on, so a blocked party cannot slip
// past by sitting in Reply-To while a clean address holds the From line.
//
// Note what this means for `allowFrom`: it is an EVERY-address gate, so a mail
// from an allowlisted sender whose Reply-To points somewhere else is rejected.
// That is the point of the defence rather than a side effect, and it is why
// the operator surfaces document allowFrom as gating the whole sender set.

export type AddressFragment = {
  address: string;
  name: string | null;
};

export type CanonicalSenderSet = {
  /** Every address observed across From/Sender/Reply-To. Lowercased. */
  all: string[];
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
  const primary = firstAddress(parsed.from)?.toLowerCase() ?? "";
  addAll(all, parsed.from);
  addAll(all, parsed.sender);
  addAll(all, parsed.replyTo);

  // Some MTAs put additional address lists under comma-separated raw From
  // header values. mailparser already expands those into an array, but we
  // also pick up the raw header text for each of the three sender headers as
  // a paranoia backstop.
  //
  // Reply-To is read here as well as from the parsed `replyTo` argument. The
  // filter pipeline passes only `from` and `headers`, never `replyTo`, so
  // before this the Reply-To defence existed in the tests and in this file's
  // own header comment while the live gate never saw the address at all.
  for (const header of ["from", "sender", "reply-to"] as const) {
    const raw = parsed.headers?.[header];
    if (!raw) {
      continue;
    }
    for (const addr of extractRawAddresses(raw)) {
      all.add(addr);
    }
  }

  const returnPathRaw = parsed.headers?.["return-path"] ?? null;
  const returnPath = returnPathRaw ? normaliseAngleBracketAddress(returnPathRaw.toLowerCase()) : null;

  return {
    all: Array.from(all).filter((a) => a !== ""),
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

export type AllowListOutcome = { outcome: "accept" } | { outcome: "reject"; reason: string; badAddresses: string[] };

/**
 * Check every address in the sender set against the allowlist. Uses glob
 * patterns (*@domain.com) or exact matches. If even one address fails the
 * check, the message is rejected.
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
