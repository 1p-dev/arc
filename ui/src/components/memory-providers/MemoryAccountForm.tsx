import { useId, useMemo, useState, type FormEvent } from "react";
import { STEP_COLUMNS } from "@/components/add-account/frame";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useGateway } from "@/gateway/hooks";
import {
  memoryAccountsApi,
  useRefreshMemoryAccounts,
  type AccountSpace,
  type MemoryAccount,
  type MemoryLeftOnOldKey,
  type MemoryProviderChoice,
} from "@/gateway/memoryAccountsApi";
import { createVaultApi, type VaultRef } from "@/gateway/vaultApi";
import { BILLING_MEANINGS } from "@/lib/billingPhrase";
import { memoryKeptAt, memoryLeavesLine, memorySaves } from "@/lib/memory-providers";

/**
 * The connect step of a memory provider in the Add an account dialog: a Fold
 * Community server's address and its key, or Fold's query address and a
 * pasted token. The key goes straight to the encrypted vault; the runtime then
 * lists the account's spaces with it before anything is kept, which proves the
 * address and the key together, and a refusal says what the provider answered.
 * Beside the form, what the provider is, how it bills and what leaves the
 * instance, in the same words its card and its memories use.
 */
export function MemoryAccountForm({
  provider,
  onBusyChange,
  onAdded,
}: {
  provider: MemoryProviderChoice;
  onBusyChange?: (busy: boolean) => void;
  /**
   * The account, the spaces its key reaches and the memories connected from it that the key did not reach
   * (empty when every one moved onto it), from the answer that kept it.
   */
  onAdded: (account: MemoryAccount, spaces: AccountSpace[], leftOnOldKey: MemoryLeftOnOldKey[]) => void;
}) {
  const gateway = useGateway();
  const vault = useMemo(() => createVaultApi(gateway), [gateway]);
  const refreshAccounts = useRefreshMemoryAccounts();
  const tokenAccount = provider.connect === "token";
  const [url, setUrl] = useState("");
  const [controlUrl, setControlUrl] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { url: useId(), control: useId(), key: useId(), error: useId() };
  const canSubmit = url.trim().length > 0 && (!tokenAccount || key.trim().length > 0) && !busy;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    let captured: VaultRef | undefined;
    try {
      if (key.trim()) {
        const host = (() => {
          try {
            return new URL(url.trim()).host;
          } catch {
            return url.trim();
          }
        })();
        captured = (
          await vault.create(
            {
              kind: "api-key",
              title: `${provider.name} ${tokenAccount ? "token" : "key"} (${host})`,
              description: tokenAccount
                ? "Personal access token for the Fold memory account."
                : `API key for the Fold Community server at ${host}.`,
              tags: ["memory", "fold"],
              aliases: [provider.name, host],
              provenance: {
                sourceType: "memory-account-ui-capture",
                sourceName: provider.name,
                provider: "fold",
                consumers: ["memory-account"],
              },
            },
            key.trim(),
          )
        ).item.ref;
      }
      const { account, spaces, leftOnOldKey } = await memoryAccountsApi.add(gateway, {
        provider: provider.id,
        url: url.trim(),
        ...(captured ? { credentialRef: captured } : {}),
        ...(tokenAccount && controlUrl.trim() ? { controlUrl: controlUrl.trim() } : {}),
      });
      setKey("");
      refreshAccounts();
      onAdded(account, spaces ?? [], leftOnOldKey ?? []);
    } catch (err) {
      if (captured) await vault.delete(captured).catch(() => {});
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  const leaves = memoryLeavesLine({ ...provider, providerName: provider.name });
  return (
    <div className={STEP_COLUMNS} data-memory-connect={provider.id}>
      <form className="min-w-0 space-y-5" onSubmit={(event) => void submit(event)} noValidate>
        <div className="space-y-1.5">
          <Label htmlFor={ids.url}>{tokenAccount ? "Query address" : "Server address"}</Label>
          <Input
            id={ids.url}
            type="url"
            inputMode="url"
            autoComplete="off"
            className="[@media(pointer:coarse)]:min-h-11"
            autoFocus
            value={url}
            disabled={busy}
            placeholder={tokenAccount ? "https://query.fold.example.com" : "https://fold.example.com"}
            aria-describedby={error ? ids.error : undefined}
            onChange={(event) => setUrl(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            {tokenAccount
              ? "Fold's query address, where searches and reads go."
              : "Your Fold Community server's address. A server elsewhere needs HTTPS."}
          </p>
        </div>
        {tokenAccount ? (
          <div className="space-y-1.5">
            <Label htmlFor={ids.control}>Control address (optional)</Label>
            <Input
              id={ids.control}
              type="url"
              inputMode="url"
              autoComplete="off"
            className="[@media(pointer:coarse)]:min-h-11"
              value={controlUrl}
              disabled={busy}
              placeholder="https://control.fold.example.com"
              onChange={(event) => setControlUrl(event.target.value)}
            />
          </div>
        ) : null}
        <div className="space-y-1.5">
          <Label htmlFor={ids.key}>{tokenAccount ? "Personal access token" : "API key (optional)"}</Label>
          <Input
            id={ids.key}
            type="password"
            autoComplete="off"
            className="[@media(pointer:coarse)]:min-h-11"
            value={key}
            disabled={busy}
            placeholder={tokenAccount ? "A token with the fold area" : "Leave empty for a server with no key"}
            onChange={(event) => setKey(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">Sent straight to the encrypted vault and never shown again.</p>
        </div>
        {error ? (
          <p id={ids.error} role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <Button type="submit" disabled={!canSubmit} className="[@media(pointer:coarse)]:min-h-11">
          {busy ? "Connecting…" : `Connect ${provider.name}`}
        </Button>
      </form>
      <aside className="min-w-0 space-y-4 text-sm" aria-label={`About ${provider.name}`}>
        <h3 className="text-sm font-semibold text-foreground">About {provider.name}</h3>
        <p className="text-muted-foreground">{provider.description}</p>
        <div className="space-y-1.5">
          <BillingChip phrase={provider.bills} />
          <p className="text-xs text-muted-foreground">{BILLING_MEANINGS[provider.bills]}</p>
        </div>
        <div className="space-y-1 text-xs text-muted-foreground">
          <p>{memoryKeptAt({ ...provider, providerName: provider.name })}</p>
          {leaves ? <p>{leaves}</p> : null}
          {memorySaves(provider) === "never" ? <p>Its projects are searched and read; agents do not save to them.</p> : null}
          {memorySaves(provider) === "later" ? <p>Its spaces are searched and read; saving to them from Player One is still to come.</p> : null}
        </div>
      </aside>
    </div>
  );
}
