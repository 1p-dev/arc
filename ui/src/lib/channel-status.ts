/**
 * What state a channel account is in, read from `channels.status`. Messaging and
 * Connections both show it, and must agree about it.
 */
export type ChannelAccount = {
  accountId: string;
  name?: string;
  enabled?: boolean;
  configured?: boolean;
  linked?: boolean;
  running?: boolean;
  connected?: boolean;
  healthState?: string;
  lastError?: string | null;
  /** Advice that is not an error: the account works, with less (Slack without agent names). */
  notices?: string[];
  lastInboundAt?: number | null;
  lastOutboundAt?: number | null;
  lastConnectedAt?: number | null;
  reconnectAttempts?: number;
  audience?: string;
  audienceType?: string;
  mode?: string;
};

export type Bucket = "connected" | "configured" | "error" | "unconfigured" | "off";

// Plugins put setup-state strings in `lastError` (e.g. WhatsApp reports
// "not linked" until QR pairing). Treat those as "needs setup", not "error".
const SETUP_STATE_RE = /^(not\s*(linked|paired|logged\s*in|configured)|no\s+(auth|credentials|token|session)|missing\s+(token|credentials|auth)|unconfigured|disconnected)\.?$/i;

export function isSetupStateMessage(msg: string | null | undefined): boolean {
  return !!msg && SETUP_STATE_RE.test(msg.trim());
}

const ERROR_HEALTH_STATES = new Set([
  "auth-failed",
  "cooldown",
  "error",
  "failed",
  "logged-out",
  "plugin-error",
  "reconnecting",
]);

function isErrorHealthState(healthState: string | null | undefined): boolean {
  return !!healthState && ERROR_HEALTH_STATES.has(healthState.trim().toLowerCase());
}

export function bucketFor(account: ChannelAccount): Bucket {
  // An explicit connection is authoritative even if the plugin still carries
  // an older error. `running` alone only means the worker is alive: retry and
  // cooldown workers must continue to show that the account needs attention.
  if (account.connected) return "connected";
  // Plugin explicitly tells us it's not set up (e.g. WhatsApp "not linked").
  // This overrides `configured: true` -- the auth dir might exist on disk but
  // the channel itself says there's no usable session.
  if (isSetupStateMessage(account.lastError)) return "unconfigured";
  if (account.lastError || isErrorHealthState(account.healthState)) return "error";
  if (account.running || account.linked) return "connected";
  if (account.configured) return "configured";
  return "unconfigured";
}
