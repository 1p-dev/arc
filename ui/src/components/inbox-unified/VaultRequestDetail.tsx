import { useCallback, useEffect, useState } from "react";
import { Check, ExternalLink, KeyRound, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { createVaultApi, type VaultAccessRequest } from "@/gateway/vaultApi";
import { canDecideVaultInline } from "@/lib/vault-inline-decide";

type Phase = "loading" | "ready" | "missing" | "failed" | "deciding" | "approved" | "denied" | "error";

/**
 * A Vault access request opened from the Inbox. Its id comes from the entry's `vault-access:` dedupe key, never from
 * its text. What it shows and offers is read again from the Vault (`accessRequests`), not from the entry, so a
 * decided or expired request never shows live buttons. Approve and Deny go through the Vault's own owner-only
 * `decideAccessRequest`, under the same rule as the chat's Vault card (`canDecideVaultInline`); otherwise the
 * request is reviewed in the Vault. The agent's reason is plain text.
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

  const load = useCallback(async () => {
    setPhase("loading");
    const api = createVaultApi(gateway);
    try {
      const all = await api.accessRequests(undefined, { allProjects: true });
      const found = all.find((r) => r.id === requestId) ?? null;
      setRequest(found);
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
    void load();
  }, [load]);

  const decide = async (decision: "approve" | "deny") => {
    setPhase("deciding");
    try {
      await createVaultApi(gateway).decideAccessRequest(requestId, decision);
      setPhase(decision === "approve" ? "approved" : "denied");
      onDecided();
    } catch {
      setPhase("error");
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
  if (phase === "failed" || phase === "missing") {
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

  const r = request as VaultAccessRequest;
  const waiting = r.status === "pending" && phase !== "approved" && phase !== "denied";
  const inline = itemKind !== null && canDecideVaultInline({ waiting, effect: r.effect, itemKind });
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
      {phase === "approved" || phase === "denied" ? (
        <p className="mt-3 text-sm text-muted-foreground" role="status">
          {phase === "approved" ? "Approved." : "Denied."}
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
        ) : null}
        {waiting && !inline ? review : null}
      </div>
    </div>
  );
}
