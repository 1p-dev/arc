/**
 * Operator-only CLIProxyAPI management panel controls inside ProviderDetailModal
 * (A-1128-06 Step 4). Renders nothing for non-router providers.
 */

import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Info, KeyRound, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useGateway } from "@/gateway/hooks";
import {
  clearRouterPanelManagementKey,
  getRouterPanelStatus,
  isRouterManagementLink,
  nameRouterPanelAccounts,
  ROUTER_INSTANCE_ID_RE,
  rotateRouterPanelClientKey,
  routerPanelLaunchPath,
  setRouterPanelManagementKey,
  type RouterNamingResult,
  type RouterPanelStatus,
} from "@/gateway/routerPanelApi";
import { captureVaultMaterial } from "@/gateway/vaultApi";
import { extractHeldRouterAccounts } from "@/lib/routerHeldAccounts";

export function RouterPanelSection({
  instanceId,
  onChangeClientKey,
  onClientKeyRotated,
}: {
  instanceId: string;
  onChangeClientKey?: () => void;
  onClientKeyRotated?: () => void;
}) {
  const gateway = useGateway();
  const [status, setStatus] = useState<RouterPanelStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"save" | "clear" | "name" | "rotate" | null>(null);
  const [askingAutoName, setAskingAutoName] = useState(false);
  const [askingRotateKey, setAskingRotateKey] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    if (!ROUTER_INSTANCE_ID_RE.test(instanceId)) {
      setStatus(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await getRouterPanelStatus(gateway, instanceId);
      setStatus(next);
      setError(null);
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, [gateway, instanceId]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  if (loading || !status?.supported) {
    return null;
  }

  const handleSaveKey = async () => {
    const trimmed = keyInput.trim();
    if (!trimmed) return;
    const baseUrl = gateway.httpBaseUrl;
    const token = gateway.token; // secret-scan-ok
    if (!baseUrl || !token) {
      setError("Reconnect to the gateway to save a management key in the Vault.");
      return;
    }
    setBusy("save");
    setError(null);
    try {
      const captured = await captureVaultMaterial(baseUrl, token, trimmed, {
        operation: "create",
        metadata: {
          kind: "secret-text",
          exposure: "secure-only",
          title: `${instanceId} management key`,
          description: `Operator-only CLIProxyAPI management key for ${instanceId}.`,
          tags: ["router-management-key", instanceId],
          aliases: [],
          provenance: {
            sourceType: "provider-ui-capture",
            provider: "cliproxy",
            accountHint: `${instanceId}:management`,
          },
        },
      });
      const updated = await setRouterPanelManagementKey(gateway, {
        instanceId,
        vaultItemId: captured.item.ref.id,
      });
      setKeyInput("");
      setStatus(updated);
      toast.success("Router management key saved to Vault.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the management key.");
    } finally {
      setBusy(null);
    }
  };

  const handleClearKey = async () => {
    setBusy("clear");
    setError(null);
    try {
      const updated = await clearRouterPanelManagementKey(gateway, instanceId);
      setStatus(updated);
      toast.success("Router management key unlinked.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not unlink the management key.");
    } finally {
      setBusy(null);
    }
  };

  // One-time operator consent for pre-existing routers that never named accounts (option a).
  const handleEnableAutoNaming = async () => {
    setAskingAutoName(false);
    setBusy("name");
    setError(null);
    try {
      const { naming, status: updated } = await nameRouterPanelAccounts(gateway, instanceId);
      setStatus(updated);
      const message = namingToast(naming);
      if (naming.ok) {
        toast.success(message);
      } else {
        setError(message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not enable automatic naming.");
    } finally {
      setBusy(null);
    }
  };

  // Zero-401 in-place rotation for an Arc-minted client key (T-1212 PR 2).
  const handleRotateClientKey = async () => {
    setAskingRotateKey(false);
    setBusy("rotate");
    setError(null);
    try {
      const result = await rotateRouterPanelClientKey(gateway, instanceId);
      setStatus(result.status);
      onClientKeyRotated?.();
      toast.success("Router client key rotated. Places, order, and billing kept.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rotate the client key.");
    } finally {
      setBusy(null);
    }
  };

  // One "Open management": the built-in panel (key injected server-side) when it is ready, otherwise the
  // router's own Management Center at its address. Setup of the built-in panel is never explained here.
  const directManagementHref = isRouterManagementLink(status.links?.management, "")
    ? status.links?.management
    : undefined;
  const managementHref = status.ready ? routerPanelLaunchPath(instanceId) : directManagementHref;
  const priorityHref = isRouterManagementLink(status.links?.priorityList, "#/routing")
    ? status.links?.priorityList
    : undefined;
  const keyProblem =
    !status.ready && (status.reason === "management_key_invalid" || status.reason === "vault_unavailable")
      ? status.reasonDetail
      : undefined;
  const showAutoNamingPrompt = status.needsAutoNamingConsent === true && status.managementKeyLinked && !keyProblem;
  const heldAccounts = extractHeldRouterAccounts(status);
  const clientKeyLabel =
    status.clientKeyKind === "minted"
      ? "Arc-managed client key"
      : status.clientKeyKind === "pasted"
        ? "Pasted client key"
        : "Client key";
  const showClientKeyRow = Boolean(status.canRotateMintedKey || onChangeClientKey);

  return (
    <section className="space-y-2" data-router-panel-section>
      <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Router management panel</h3>
      {/* Not `DETAIL_CARD`: that one parts every child with a line, and here the paragraphs and the reasons have none. */}
      <div className="space-y-3 rounded-xl bg-card p-4 shadow-surface">
        <p className="text-xs text-muted-foreground">
          Opens CLIProxyAPI&apos;s Management Center in a new tab. The router decides which account serves each
          request, in the order set in its priority list. The management key stays in your Vault.
        </p>
        <p className="text-xs text-muted-foreground" data-router-off-accounts-note>
          Accounts you&apos;ve turned off in Arc can still be chosen by the router for plain requests from other apps.{" "}
          {managementHref ? (
            <>
              Remove them in{" "}
              <a
                href={managementHref}
                target="_blank"
                rel="noopener noreferrer"
                data-router-off-accounts-link
                className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
              >
                CLIProxyAPI
              </a>{" "}
              to stop that.
            </>
          ) : (
            "Remove them in CLIProxyAPI to stop that."
          )}
        </p>

        {showClientKeyRow ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[hsl(var(--divider))] pt-3 text-xs"
            data-router-client-key-row
          >
            <span className="flex items-center gap-1.5 font-medium text-foreground">
              <KeyRound className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              {clientKeyLabel}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {status.canRotateMintedKey ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => setAskingRotateKey(true)}
                    data-router-rotate-client-key
                    className="h-7 px-2.5 text-xs"
                  >
                    <RefreshCw
                      className={`mr-1 h-3.5 w-3.5${busy === "rotate" ? " animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    {busy === "rotate" ? "Rotating…" : "Rotate client key"}
                  </Button>
                  <AlertDialog
                    open={askingRotateKey}
                    onOpenChange={(next) => (next ? undefined : setAskingRotateKey(false))}
                  >
                    <AlertDialogContent data-router-rotate-key-dialog>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Rotate client key?</AlertDialogTitle>
                        <AlertDialogDescription asChild>
                          <div className="space-y-2 text-left">
                            <p>
                              Arc will add a new client key on the router, switch over without interrupting in-flight
                              turns, and remove the old key.
                            </p>
                            <p>Your places, pool order, and billing settings stay unchanged.</p>
                          </div>
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction onClick={() => void handleRotateClientKey()}>
                          Rotate client key
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </>
              ) : onChangeClientKey ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={busy !== null}
                  onClick={onChangeClientKey}
                  data-router-change-client-key
                  className="h-7 px-2.5 text-xs"
                >
                  Change key
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {status.managementKeyLinked ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[hsl(var(--divider))] pt-3 text-xs">
            <span className="flex items-center gap-1.5 font-medium text-foreground">
              <KeyRound className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              {status.managementKeyItem
                ? status.managementKeyItem.title || status.managementKeyItem.name
                : "Management key linked in Vault"}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              onClick={() => void handleClearKey()}
              className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
            >
              <Trash2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              Unlink key
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              type="password"
              value={keyInput}
              onChange={(event) => setKeyInput(event.target.value)}
              placeholder="CLIProxyAPI management key"
              autoComplete="off"
              aria-label="CLIProxyAPI management key"
              disabled={busy !== null}
              className="h-8 text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy !== null || !keyInput.trim()}
              onClick={() => void handleSaveKey()}
              className="h-8 shrink-0 text-xs"
            >
              {busy === "save" ? "Saving…" : "Save key to Vault"}
            </Button>
          </div>
        )}
        {keyProblem ? (
          <p className="text-xs text-muted-foreground" data-router-panel-reason={status.reason}>
            {keyProblem}
          </p>
        ) : null}

        {error ? (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        ) : null}

        {managementHref || priorityHref ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-[hsl(var(--divider))] pt-3" data-router-management-links>
            {managementHref ? (
              <Button asChild size="sm" className="h-8 text-xs">
                <a
                  href={managementHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-router-link="management"
                  data-router-link-via={status.ready ? "panel" : "direct"}
                >
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  Open management
                </a>
              </Button>
            ) : null}
            {priorityHref ? (
              <Button asChild size="sm" variant="secondary" className="h-8 text-xs">
                <a href={priorityHref} target="_blank" rel="noopener noreferrer" data-router-link="priority-list">
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  Priority list
                </a>
              </Button>
            ) : null}
          </div>
        ) : null}

        {heldAccounts.length > 0 ? (
          <ul
            className="space-y-1.5 border-t border-[hsl(var(--divider))] pt-3"
            aria-label="Router accounts held by a direct sign-in"
            data-router-panel-held-accounts
          >
            {heldAccounts.map((item) => (
              <li key={item.key} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  <Info className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-warn))]" aria-hidden="true" />
                  <span>{item.displayName}</span>
                </span>
                <span className="text-muted-foreground">{item.statusText}</span>
              </li>
            ))}
          </ul>
        ) : null}

        {showAutoNamingPrompt ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[hsl(var(--divider))] pt-3"
            data-router-auto-naming-consent
          >
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              This router has unnamed accounts and automatic naming is not enabled yet. Enable it once so Arc names
              them automatically and shows each account on its own.
            </p>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 shrink-0 text-xs"
              disabled={busy !== null}
              onClick={() => setAskingAutoName(true)}
              data-router-enable-auto-naming
            >
              {busy === "name" ? "Enabling…" : "Enable automatic naming"}
            </Button>
            <AlertDialog open={askingAutoName} onOpenChange={(next) => (next ? undefined : setAskingAutoName(false))}>
              <AlertDialogContent data-router-auto-naming-dialog>
                <AlertDialogHeader>
                  <AlertDialogTitle>Enable automatic naming?</AlertDialogTitle>
                  <AlertDialogDescription asChild>
                    <div className="space-y-3 text-left">
                      <p>
                        Arc will name unnamed accounts behind this router (a1, a2, and so on) now and automatically as
                        new accounts are added, so each appears as its own account here.
                      </p>
                      <p data-router-auto-naming-shared>
                        Other apps that use this router will see these names too: its model list will also show each
                        model as a1/&lt;model&gt;, a2/&lt;model&gt;.
                      </p>
                      <p>Accounts that already have a name keep it. The router still decides their order.</p>
                    </div>
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void handleEnableAutoNaming()}>
                    Enable automatic naming
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** One line on what enabling automatic naming did. */
export function namingToast(naming: RouterNamingResult): string {
  if (!naming.ok) {
    return naming.message ?? "Could not enable automatic naming.";
  }
  const named = [...(naming.named ?? []), ...(naming.unverified ?? [])].map((n) => n.prefix);
  if (named.length === 0) {
    return "Automatic naming enabled. No account needed a name.";
  }
  return `Named ${named.length === 1 ? "1 account" : `${named.length} accounts`}: ${named.join(", ")}. Each starts switched off for every use.`;
}
