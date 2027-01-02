import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, ExternalLink, KeyRound, X } from "lucide-react";
import { parseFlowPrincipalId } from "@/components/settings/vault/vault-names";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { createVaultApi, type VaultAccessRequest, type VaultActorRef } from "@/gateway/vaultApi";
import { canDecideVaultInline } from "@/lib/vault-inline-decide";
import { VAULT_FLOW_CONNECTION_NOTE, vaultFlowConnectionAccessLabel } from "@/lib/vaultBillNote";
import { useAgentList } from "@/monitors/hooks";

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
  const agents = useAgentList();
  const projectCtx = useProjectOptional();
  const [request, setRequest] = useState<VaultAccessRequest | null>(null);
  const [itemKind, setItemKind] = useState<string | null>(null);
  const [itemProjectId, setItemProjectId] = useState<string | null>(null);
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
        setItemKind(null);
        setItemProjectId(null);
        setPhase("missing");
        return;
      }
      // Without the item's kind the rule can't be checked: the request is then reviewed in the Vault.
      try {
        const item = await api.item({ source: "vault", provider: "player-one", id: found.itemId });
        setItemKind(item?.metadata?.kind ?? null);
        setItemProjectId(item?.projectId?.trim() || null);
      } catch {
        setItemKind(null);
        setItemProjectId(null);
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
      // Preserve enriched display fields (`flowConnection`, `itemTitle`) that the decide RPC does not echo.
      if (returned && returned.id === requestId) {
        setRequest((prev) =>
          prev
            ? {
                ...prev,
                ...returned,
                flowConnection: returned.flowConnection ?? prev.flowConnection,
                itemTitle: returned.itemTitle ?? prev.itemTitle,
                itemProjectId: returned.itemProjectId ?? prev.itemProjectId,
              }
            : returned,
        );
      } else {
        await load();
      }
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
  const flowConnection = r.flowConnection;
  const requesterFlow = parseFlowPrincipalId(r.requester.principalId);
  const requesterName = requesterFlow
    ? requesterFlow.flowName
    : (r.requester.principalId && agents.find((agent) => agent.id === r.requester.principalId)?.name?.trim()) ||
      r.requester.principalId ||
      "An agent";
  // A request can come back with nobody named as its recipient; it then has no project either.
  const targetProjectId = r.target?.projectId;
  const targetProjectName = targetProjectId
    ? (projectCtx?.projects.find((project) => project.id === targetProjectId)?.name ?? targetProjectId)
    : undefined;
  const sourceProjectId = itemProjectId ?? r.itemProjectId?.trim() ?? undefined;
  const sourceProjectName = sourceProjectId
    ? (projectCtx?.projects.find((project) => project.id === sourceProjectId)?.name ?? sourceProjectId)
    : undefined;
  const crossProject = Boolean(sourceProjectId && targetProjectId && sourceProjectId !== targetProjectId);
  const inline =
    waiting &&
    r.canBill !== true &&
    !crossProject &&
    (Boolean(flowConnection) || samePrincipal(r.requester, r.target)) &&
    itemKind !== null &&
    canDecideVaultInline({ waiting, effect: r.effect, itemKind });
  const accountLabel = r.itemTitle || "connected account";
  const title = r.itemTitle ? `Use “${r.itemTitle}” from the Vault?` : "Use an item from the Vault?";
  const flowChip = flowConnection ? (
    <code
      dir="ltr"
      className="break-all rounded bg-muted px-1 py-0.5 font-mono text-[0.92em] font-medium [unicode-bidi:isolate]"
    >
      {flowConnection.flow}
    </code>
  ) : null;
  const flowProjectSpan = targetProjectName ? (
    <>
      {" "}
      in project <span className="font-semibold">{targetProjectName}</span>
    </>
  ) : null;
  return (
    <div className="mx-auto w-full max-w-[795px] px-4 py-4" data-inbox-vault-request={requestId}>
      <div className="flex items-start gap-2">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        {flowConnection ? (
          <p className="text-sm leading-snug text-foreground">
            {status === "approved" ? (
              <>
                <span className="font-semibold">Approved:</span> the flow {flowChip}
                {flowProjectSpan} can use <span className="font-semibold">{accountLabel}</span>
              </>
            ) : status === "denied" ? (
              <>
                <span className="font-semibold">Denied:</span> the flow {flowChip}
                {flowProjectSpan} cannot use <span className="font-semibold">{accountLabel}</span>
              </>
            ) : status === "expired" ? (
              <>
                <span className="font-semibold">Expired:</span> the flow {flowChip}
                {flowProjectSpan} was not given <span className="font-semibold">{accountLabel}</span>
              </>
            ) : requesterFlow ? (
              <>
                The flow {flowChip}
                {flowProjectSpan} asks to use <span className="font-semibold">{accountLabel}</span>
              </>
            ) : (
              <>
                <span className="font-semibold">{requesterName}</span> asks to let the flow {flowChip}
                {flowProjectSpan} use <span className="font-semibold">{accountLabel}</span>
              </>
            )}
          </p>
        ) : (
          <p className="text-sm font-semibold text-foreground">{title}</p>
        )}
      </div>
      {flowConnection ? (
        <>
          {waiting ? (
            <p className="mt-1.5 text-sm text-muted-foreground" data-inbox-vault-flow-note>
              {VAULT_FLOW_CONNECTION_NOTE}
            </p>
          ) : null}
          {crossProject && sourceProjectName && targetProjectName ? (
            <Notice tone="warning" accent className="mt-3" data-inbox-vault-cross-project>
              <AlertTriangle aria-hidden="true" />
              <NoticeText>
                Cross-project access: this connected account belongs to project{" "}
                <span className="font-semibold">{sourceProjectName}</span> and this request grants access in project{" "}
                <span className="font-semibold">{targetProjectName}</span>. Review it in the Vault before approving.
              </NoticeText>
            </Notice>
          ) : null}
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 border-t border-border pt-3 text-xs text-foreground/75">
            <dt className="text-muted-foreground">Account</dt>
            <dd className="min-w-0 break-words">{accountLabel}</dd>
            <dt className="text-muted-foreground">Requested by</dt>
            <dd className="min-w-0 break-words">
              {requesterFlow ? (
                <>
                  The flow{" "}
                  <code
                    dir="ltr"
                    className="break-all rounded bg-muted px-1 py-0.5 font-mono text-[0.92em] font-medium [unicode-bidi:isolate]"
                  >
                    {requesterFlow.flowName}
                  </code>
                </>
              ) : (
                requesterName
              )}
            </dd>
            <dt className="text-muted-foreground">Access for</dt>
            <dd className="min-w-0 break-words">
              The flow{" "}
              <code
                dir="ltr"
                className="break-all rounded bg-muted px-1 py-0.5 font-mono text-[0.92em] font-medium [unicode-bidi:isolate]"
              >
                {flowConnection.flow}
              </code>
            </dd>
            {crossProject && sourceProjectName ? (
              <>
                <dt className="text-muted-foreground">Account project</dt>
                <dd className="min-w-0 break-words">{sourceProjectName}</dd>
              </>
            ) : null}
            {targetProjectName ? (
              <>
                <dt className="text-muted-foreground">{crossProject ? "Flow project" : "Project"}</dt>
                <dd className="min-w-0 break-words">{targetProjectName}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">Permissions</dt>
            <dd className="min-w-0 break-words" data-inbox-vault-permissions>
              {vaultFlowConnectionAccessLabel(flowConnection.access)}
            </dd>
            {r.reason ? (
              <>
                <dt className="text-muted-foreground">Reason</dt>
                <dd className="min-w-0 break-words" data-inbox-vault-reason>
                  {r.reason}
                </dd>
              </>
            ) : null}
          </dl>
        </>
      ) : (
        <>
          <p className="mt-1 text-xs text-muted-foreground">
            {r.actions.join(", ")}
            {r.requester.principalId ? ` · asked by ${requesterName}` : ""}
          </p>
          {crossProject && sourceProjectName && targetProjectName ? (
            <Notice tone="warning" accent className="mt-3" data-inbox-vault-cross-project>
              <AlertTriangle aria-hidden="true" />
              <NoticeText>
                Cross-project access: this item belongs to project{" "}
                <span className="font-semibold">{sourceProjectName}</span> and this request grants access in project{" "}
                <span className="font-semibold">{targetProjectName}</span>. Review it in the Vault before approving.
              </NoticeText>
            </Notice>
          ) : null}
          {r.reason ? (
            // The agent's words, as text only.
            <p className="mt-3 whitespace-pre-wrap break-words text-sm text-foreground" data-inbox-vault-reason>
              {r.reason}
            </p>
          ) : null}
        </>
      )}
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
