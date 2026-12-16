import { useCallback, useEffect, useState } from "react";
import { Check, ExternalLink, KeyRound, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { createVaultApi, type VaultAccessRequest, type VaultActorRef } from "@/gateway/vaultApi";
import { canDecideVaultInline } from "@/lib/vault-inline-decide";

type Phase = "loading" | "ready" | "missing" | "failed" | "deciding" | "error";

/** The same principal on both sides: a missing target counts as different. */
function samePrincipal(a: VaultActorRef | undefined, b: VaultActorRef | undefined): boolean {
  return Boolean(a && b) && a?.principalType === b?.principalType && (a?.principalId ?? "") === (b?.principalId ?? "");
}

/** What a request that is no longer waiting says, from the Vault's own status. */
const SETTLED_TEXT: Record<string, string> = {
  approved: "Approved.",
  denied: "Denied.",
  expired: "This request expired before anyone decided it.",
  cancelled: "This request was withdrawn.",
};

/**
 * A Vault access request opened from the Inbox. Its id comes from the entry's `vault-access:` dedupe key, never from
 * its text. What it shows and offers is read again from the Vault (`accessRequests`), not from the entry.
 *
 * Approve and Deny show only for a request that is still waiting and that the chat's Vault card would decide in place
 * (`canDecideVaultInline`), and only when nothing about it needs the Vault page's fuller view: a request that billing
 * can reach (its spend warning lives on the Vault page), one granted to someone other than the agent that asked, or an
 * item whose kind can't be read. Everything else is reviewed in the Vault. A decision goes through the Vault's own
 * owner-only `decideAccessRequest`, and what shows after it is the status the Vault returns, never the button
 * pressed. A request that expires while open loses its buttons. The agent's reason is plain text.
 */
export function VaultRequestDetail({
  requestId,
  onDecided,
  onOpenVault,
}: {
  requestId: string;
  onDecided: () => void;
  onOpenVault: (path: string) => void;
}) {
  const gateway = useGateway();
  const [request, setRequest] = useState<VaultAccessRequest | null>(null);
  const [itemKind, setItemKind] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    const api = createVaultApi(gateway);
    try {
      const all = await api.accessRequests(undefined, { allProjects: true });
      const found = all.find((r) => r.id === requestId) ?? null;
      setRequest(found);
      setNow(Date.now());
      if (!found) {
        setPhase("missing");
        return;
      }
      // Without the item's kind the rule can't be checked: the request is then reviewed in the Vault.
      try {
        const item = await api.item({ source: "vault", provider: "player-one", id: found.itemId });
        setItemKind(item?.metadata?.kind ?? null);
      } catch {
        setItemKind(null);
      }
      setPhase("ready");
    } catch {
      setPhase("failed");
    }
  }, [gateway, requestId]);

  useEffect(() => {
    setPhase("loading");
    void load();
  }, [load]);

  // A waiting request expires on the Vault's clock: once that passes, it shows as expired, with no buttons.
  const expiresAt = request?.status === "pending" ? request.expiresAt : undefined;
  useEffect(() => {
    if (typeof expiresAt !== "number") return;
    const wait = expiresAt - Date.now();
    if (wait <= 0) {
      setNow(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), wait);
    return () => window.clearTimeout(timer);
  }, [expiresAt]);

  const decide = async (decision: "approve" | "deny") => {
    setPhase("deciding");
    try {
      const returned = await createVaultApi(gateway).decideAccessRequest(requestId, decision);
      // The Vault's answer, not the press: a request decided elsewhere or expired comes back as it is.
      if (returned && returned.id === requestId) setRequest(returned);
      else await load();
      setNow(Date.now());
      setPhase("ready");
      onDecided();
    } catch {
      setPhase("error");
      void load().then(() => setPhase("error"));
    }
  };

  const vaultPath = `/admin/vault?request=${encodeURIComponent(requestId)}`;
  const review = (
    <Button type="button" variant="outline" size="sm" onClick={() => onOpenVault(vaultPath)}>
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
      Review in Vault
    </Button>
  );

  if (phase === "loading") {
    return <p className="mx-auto w-full max-w-[795px] px-4 py-4 text-sm text-muted-foreground">Reading the request…</p>;
  }
  if (phase === "failed" || phase === "missing" || !request) {
    return (
      <div className="mx-auto w-full max-w-[795px] space-y-3 px-4 py-4">
        <Notice tone={phase === "failed" ? "danger" : "neutral"} role={phase === "failed" ? "alert" : "status"}>
          <NoticeText>
            {phase === "failed" ? "Couldn’t read this request from the Vault." : "This request is no longer waiting in the Vault."}
          </NoticeText>
        </Notice>
        {review}
      </div>
    );
  }

  const r = request;
  const expiredByClock = r.status === "pending" && typeof r.expiresAt === "number" && r.expiresAt <= now;
  const status = expiredByClock ? "expired" : r.status;
  const waiting = status === "pending";
  const inline =
    waiting &&
    r.canBill !== true &&
    samePrincipal(r.requester, r.target) &&
    itemKind !== null &&
    canDecideVaultInline({ waiting, effect: r.effect, itemKind });
  const title = r.itemTitle ? `Use “${r.itemTitle}” from the Vault?` : "Use an item from the Vault?";
  return (
    <div className="mx-auto w-full max-w-[795px] px-4 py-4" data-inbox-vault-request={requestId}>
      <div className="flex items-start gap-2">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <p className="text-sm font-semibold text-foreground">{title}</p>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {r.actions.join(", ")}
        {r.requester.principalId ? ` · asked by ${r.requester.principalId}` : ""}
      </p>
      {r.reason ? (
        // The agent's words, as text only.
        <p className="mt-3 whitespace-pre-wrap break-words text-sm text-foreground" data-inbox-vault-reason>
          {r.reason}
        </p>
      ) : null}
      {!waiting ? (
        <p className="mt-3 text-sm text-muted-foreground" role="status" data-inbox-vault-status={status}>
          {SETTLED_TEXT[status] ?? "This request is no longer waiting."}
        </p>
      ) : null}
      {phase === "error" ? (
        <p className="mt-3 text-sm text-destructive" role="alert">
          The decision wasn’t saved. Try again, or review it in the Vault.
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {inline ? (
          <>
            <Button type="button" size="sm" disabled={phase === "deciding"} onClick={() => void decide("approve")}>
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              Approve
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={phase === "deciding"} onClick={() => void decide("deny")}>
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              Deny
            </Button>
          </>
        ) : (
          review
        )}
      </div>
    </div>
  );
}
