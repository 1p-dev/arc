export type VaultRequestKind = "access" | "capability";
export type VaultRequestRef = { kind: VaultRequestKind; id: string };

const VAULT_REVIEW_CTA_TAIL = /\s*Please approve or deny this request in Arc:\s*\S+\s*$/;

/** Strip the channel-link call to action from the end of a Vault request title for the in-app Inbox row and entry card. */
export function vaultRowTitle(subject: string): string {
  const stripped = subject.replace(VAULT_REVIEW_CTA_TAIL, "").trim();
  return stripped || subject;
}

/** The Vault request an entry stands for, from its server-provided `vaultRequest` field only, never from dedupeKey, text, or action.path. */
export function vaultRequestIdOf(raw: unknown): VaultRequestRef | null {
  const vr = raw && typeof raw === "object" ? (raw as { vaultRequest?: unknown }).vaultRequest : undefined;
  if (!vr || typeof vr !== "object") return null;
  const kind = (vr as { kind?: unknown }).kind;
  const rawId = (vr as { id?: unknown }).id;
  if (kind !== "access" && kind !== "capability") return null;
  if (typeof rawId !== "string") return null;
  const id = rawId.trim();
  return id && /^[A-Za-z0-9._:-]+$/.test(id) ? { kind, id } : null;
}
