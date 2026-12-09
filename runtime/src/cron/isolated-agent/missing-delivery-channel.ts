// Plain-word reporting for a scheduled task whose delivery channel isn't set
// up on this Arc (e.g. an imported task from another Arc). Kept pure and
// separate from `delivery-target.ts` so test mocks of the target resolver stay
// decoupled from the formatting and channel-id sanitisation helpers.

const SAFE_DELIVERY_CHANNEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/**
 * Runtime-safe delivery channel token for plain-text error reporting and
 * owner notices. Rejects control characters, whitespace and arbitrary prose
 * from untrusted backup payloads.
 */
export function sanitizeDeliveryChannelId(channel: string | undefined): string | undefined {
  if (typeof channel !== "string") {
    return undefined;
  }
  const normalized = channel.trim().toLowerCase();
  return SAFE_DELIVERY_CHANNEL_ID_RE.test(normalized) ? normalized : undefined;
}

export function formatMissingDeliveryChannelError(channel: string | undefined): string {
  const safe = sanitizeDeliveryChannelId(channel) ?? "unknown";
  return `delivery channel ${safe} isn't set up here`;
}
