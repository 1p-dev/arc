/**
 * The Webhooks page's data: the rows `webhook.list` answers, turned into one
 * shape, and the words the page uses for each kind. flow_trigger, one_shot and
 * consumer are the flow engine's own webhooks; notify and agent_turn are the
 * runtime's `/webhooks` endpoints from the unified registry (the built-in wake
 * reports as agent_turn).
 */

export type WebhookKind = "one_shot" | "flow_trigger" | "consumer" | "notify" | "agent_turn";

/** How a webhook checks a caller: the address is the secret, a signed body, or a token in a header. */
export type WebhookAuth = "path" | "hmac" | "bearer";

export type WebhookEntry = {
  kind: WebhookKind;
  name: string;
  url: string;
  createdAt: number;
  lastFiredAt: number | null;
  fireCount: number;
  signed: boolean;
  revocable: boolean;
  // unified-registry rows (notify / agent_turn) only:
  id?: string;
  enabled?: boolean;
  source?: string;
  lastError?: string | null;
  authMode?: WebhookAuth;
  // one-shot only:
  runId?: string;
  correlationId?: string;
  expiresAt?: number;
  contentTypes?: string[];
  maxBytes?: number;
  ipAllowlist?: string[] | null;
  // flow trigger only:
  flowName?: string;
  flowPath?: string;
  workspaceId?: string;
  subscriptionId?: string;
  signingSecretEnv?: string | null;
  signingHeader?: string | null;
  signingAlgorithm?: string | null;
  // consumer only:
  consumer?: { kind: "callback"; id: string } | { kind: "event"; topic: string };
  ownerTag?: string | null;
};

/** Row shape of the unified-registry `endpoints` array from webhook.list (Plan 04). */
type EndpointListRow = {
  id: string;
  name: string;
  url: string;
  kind: WebhookKind;
  source: string;
  owner: string | null;
  creator: string | null;
  auth?: { mode?: string; signingHeader?: string | null };
  enabled: boolean;
  fireCount: number;
  lastFiredAt: number | null;
  lastError: string | null;
  createdAt: number;
  expiresAt: number | null;
  revocable: boolean;
};

export type WebhookListPayload = {
  publicUrl: string | null;
  counts: { oneShot: number; flowTrigger: number; consumer: number; endpoint?: number };
  oneShots: WebhookEntry[];
  flowTriggers: WebhookEntry[];
  consumers: WebhookEntry[];
  // Present on newer runtimes; absent on older ones (back-compat).
  endpoints?: EndpointListRow[];
};

/** Map a unified-registry row to the page's WebhookEntry shape. */
function endpointToEntry(e: EndpointListRow): WebhookEntry {
  const mode = e.auth?.mode;
  return {
    kind: e.kind,
    name: e.name,
    url: e.url,
    createdAt: e.createdAt,
    lastFiredAt: e.lastFiredAt,
    fireCount: e.fireCount,
    signed: mode === "hmac",
    authMode: mode === "hmac" || mode === "bearer" ? mode : "path",
    signingHeader: e.auth?.signingHeader ?? null,
    id: e.id,
    enabled: e.enabled,
    // Config-source rows are disabled (override), not revoked -- the reconcile
    // would re-add a revoked config row. Agent/runtime rows are revocable.
    revocable: e.revocable && e.source !== "config",
    source: e.source,
    lastError: e.lastError,
    ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}),
    ownerTag: e.owner ?? e.creator ?? e.source,
  };
}

/** Every webhook the list names, in the order the runtime keeps them. */
export function webhookEntries(data: WebhookListPayload | null): WebhookEntry[] {
  if (!data) return [];
  return [
    ...data.oneShots,
    ...data.flowTriggers,
    ...data.consumers,
    // Unified-registry rows (runtime /hooks notify/agent_turn) -- absent on
    // older runtimes; legacy arrays above never overlap these (different stores).
    ...(data.endpoints ?? []).map(endpointToEntry),
  ];
}

export function webhookKey(entry: WebhookEntry): string {
  return `${entry.kind}:${entry.name}:${entry.subscriptionId ?? entry.correlationId ?? entry.runId ?? entry.url}`;
}

/** The registry's rows can be switched off and on; the flow engine's cannot. */
export function webhookCanSwitch(entry: WebhookEntry): boolean {
  return (entry.kind === "notify" || entry.kind === "agent_turn") && Boolean(entry.id);
}

/**
 * The kinds in the order the page shows them, each with its section's title,
 * the filter's word and one line on what a post to it does.
 */
export const WEBHOOK_KINDS: ReadonlyArray<{ kind: WebhookKind; title: string; description: string }> = [
  {
    kind: "agent_turn",
    title: "Agent turns",
    description: "Each post runs a turn for an agent on what was sent. The built-in wake address is one of these.",
  },
  {
    kind: "notify",
    title: "Messages",
    description: "Each post becomes a message delivered straight to a chat or channel, with no agent turn.",
  },
  {
    kind: "flow_trigger",
    title: "Flow triggers",
    description: "Each post starts a new run of its flow. The flow owns it: remove the flow to remove the webhook.",
  },
  {
    kind: "one_shot",
    title: "One-shot",
    description: "Made by a running flow to wait for one reply. It stops after one post or when it expires.",
  },
  {
    kind: "consumer",
    title: "Internal",
    description: "Registered by another part of Player One, such as a calendar sync, which decides how long it lives.",
  },
];

/** What the header's filter matches: the name, the address, the flow and the owner. */
export function webhookMatches(entry: WebhookEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [entry.name, entry.url, entry.flowName, entry.ownerTag]
    .some((value) => typeof value === "string" && value.toLowerCase().includes(q));
}

/** Who or what the webhook belongs to, in a few words, or nothing when the list does not say. */
export function webhookOwner(entry: WebhookEntry): string | null {
  switch (entry.kind) {
    case "flow_trigger":
      return entry.flowName ? `Flow: ${entry.flowName}` : null;
    case "one_shot":
      return entry.runId ? `Run ${shortId(entry.runId)}` : null;
    case "consumer":
      if (entry.ownerTag) return `Owner: ${entry.ownerTag}`;
      if (!entry.consumer) return null;
      return entry.consumer.kind === "callback" ? `Callback ${entry.consumer.id}` : `Topic ${entry.consumer.topic}`;
    default:
      // A row set in config says so beside its switch, where Revoke would be.
      if (entry.source === "config") return null;
      return entry.ownerTag ? `Owner: ${entry.ownerTag}` : null;
  }
}

function shortId(s: string): string {
  return s.length > 12 ? s.slice(0, 10) + "…" : s;
}

/** "35m ago", "in 40m": a time near now, in the page's short form. */
export function relativeTime(ts: number, now = Date.now()): string {
  const diff = ts - now;
  const past = diff < 0;
  const abs = Math.abs(diff);
  const minutes = Math.floor(abs / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  let v: string;
  if (abs < 60_000) v = `${Math.floor(abs / 1000)}s`;
  else if (minutes < 60) v = `${minutes}m`;
  else if (hours < 48) v = `${hours}h`;
  else v = `${days}d`;
  return past ? `${v} ago` : `in ${v}`;
}
