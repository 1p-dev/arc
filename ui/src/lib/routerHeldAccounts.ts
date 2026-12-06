import type { RouterPanelStatus } from "@/gateway/routerPanelApi";
import { providerDisplayName } from "@/lib/provider-display";

/** Plain-English status for a router account refused by adapter sync (`hand-made-profile`). */
export const HELD_BY_DIRECT_SIGNIN_STATUS = "Held by a direct sign-in; the router's login is unused";

export interface HeldRouterAccount {
  key: string;
  /** Human-readable service and account label (never a raw profile id, prefix, or auth index). */
  displayName: string;
  statusText: string;
}

const OPAQUE_PREFIX_RE = /^a\d+$/i;
const OPAQUE_HEX_REF_RE = /^[a-f0-9]{8,}$/i;

function isHumanAccountLabel(label: string | undefined, ref: string): label is string {
  if (typeof label !== "string") return false;
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (trimmed === ref.trim()) return false;
  if (trimmed.includes(":via:")) return false;
  if (OPAQUE_PREFIX_RE.test(trimmed)) return false;
  if (OPAQUE_HEX_REF_RE.test(trimmed)) return false;
  return true;
}

/**
 * Extract every router account whose adapter sync recorded a `hand-made-profile` refusal
 * (`heldByDirectSignIn: true` on `routers.panel.status`).
 */
export function extractHeldRouterAccounts(
  status: Pick<RouterPanelStatus, "accounts"> | null | undefined,
): HeldRouterAccount[] {
  const upstreams = status?.accounts?.upstreams;
  if (!Array.isArray(upstreams) || upstreams.length === 0) return [];
  const out: HeldRouterAccount[] = [];
  for (const upstream of upstreams) {
    const serviceName = providerDisplayName(upstream.id);
    for (const account of upstream.accounts ?? []) {
      if (account.heldByDirectSignIn !== true) continue;
      const accountLabel = isHumanAccountLabel(account.label, account.ref) ? account.label.trim() : undefined;
      out.push({
        key: `${upstream.id}:${account.ref}`,
        displayName: accountLabel ? `${serviceName} · ${accountLabel}` : serviceName,
        statusText: HELD_BY_DIRECT_SIGNIN_STATUS,
      });
    }
  }
  return out;
}
