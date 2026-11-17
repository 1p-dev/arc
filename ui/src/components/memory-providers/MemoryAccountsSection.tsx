import { useState } from "react";
import { Link } from "react-router-dom";
import { AccountTestControl } from "@/components/account-test/AccountTestControl";
import { AddAccountDialog, type AddAccountOpening } from "@/components/add-account/AddAccountDialog";
import { ProviderLogo } from "@/components/ProviderLogo";
import { BillingChip } from "@/components/routing-list/BillingChip";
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
import { Switch } from "@/components/ui/switch";
import { useGateway } from "@/gateway/hooks";
import { memoryAccountsApi, useMemoryAccounts, type MemoryAccount } from "@/gateway/memoryAccountsApi";
import { billingCanCost } from "@/lib/billingPhrase";
import { MEMORY_PLACE_WORDS, memoryKeptAt, memoryLeavesLine, memoryPlaceLine, memoryUseLine } from "@/lib/memory-providers";
import { toast } from "sonner";
import { ConnectMemorySheet } from "./ConnectMemorySheet";

/**
 * The Accounts page's Memory group (memory-space-providers, section 03): the
 * instance's own chat index and its bundled Fold Community, listed without
 * being added, then each Fold Community server and Fold account the operator
 * added. Each row says where its memories are kept, how it bills and what
 * leaves the instance, and carries its one switch, Memory: used automatically
 * or only when picked. Switching on a use that can bill asks once, as every
 * account's does. From an added account the operator connects its memories to
 * projects; they then show on the Memories page.
 *
 * Adding one is the page's own Add an account dialog, on its Memory group.
 */
export function MemoryAccountsSection() {
  const { data, refresh } = useMemoryAccounts();
  const accounts = data?.accounts ?? [];
  const [opening, setOpening] = useState<AddAccountOpening | null>(null);
  const [connecting, setConnecting] = useState<MemoryAccount | null>(null);
  if (accounts.length === 0) return null;
  return (
    <section aria-labelledby="memory-accounts-title" className="space-y-3" data-memory-accounts>
      <div className="space-y-1">
        <h2 id="memory-accounts-title" className="text-base font-semibold text-foreground">
          Memory
        </h2>
        <p className="text-sm text-muted-foreground">
          Where agents keep and search what they remember. Connect a memory from an account to your projects, and it
          shows on the <Link to="/manage/memories" className="text-primary hover:underline">Memories</Link> page.
        </p>
      </div>
      <ul className="space-y-3">
        {accounts.map((account) => (
          <MemoryAccountRow
            key={account.id}
            account={account}
            onChanged={() => void refresh()}
            onFinishStep={() => setOpening({ step: "memory-used-for", account })}
            onConnect={() => setConnecting(account)}
          />
        ))}
      </ul>
      <AddAccountDialog
        open={opening !== null}
        opensOn={opening ?? { step: "choose", group: "memory" }}
        onClose={() => setOpening(null)}
        onAdded={() => void refresh()}
      />
      <ConnectMemorySheet
        account={connecting}
        onClose={() => setConnecting(null)}
        onConnected={() => void refresh()}
      />
    </section>
  );
}

function MemoryAccountRow({
  account,
  onChanged,
  onFinishStep,
  onConnect,
}: {
  account: MemoryAccount;
  onChanged: () => void;
  onFinishStep: () => void;
  onConnect: () => void;
}) {
  const gateway = useGateway();
  const [asking, setAsking] = useState<"bill" | "remove" | null>(null);
  const [busy, setBusy] = useState(false);
  const leaves = memoryLeavesLine(account);
  const on = account.place === "automatic";

  const setPlace = async (automatic: boolean) => {
    setBusy(true);
    try {
      await memoryAccountsApi.setPlace(gateway, { id: account.id, place: automatic ? "automatic" : "when-picked" });
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setAsking(null);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await memoryAccountsApi.remove(gateway, account.id);
      toast.success(`Removed ${account.name}.`);
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setAsking(null);
    }
  };

  return (
    <li className="rounded-2xl bg-card p-4 shadow-surface" data-memory-account={account.id}>
      <div className="flex min-w-0 items-start gap-3">
        <ProviderLogo
          providerId={account.provider}
          name={account.providerName}
          className="h-9 w-9 shrink-0 rounded-[10px]"
          fallbackClassName="bg-primary/10 text-primary"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">{account.name}</span>
            <BillingChip phrase={account.bills} />
          </div>
          <p className="text-xs text-muted-foreground">
            {account.own ? "This instance's own. " : ""}
            {memoryKeptAt(account)}
            {leaves ? ` ${leaves}` : ""}
          </p>
        </div>
        {account.own ? null : (
          <Switch
            checked={on}
            disabled={busy}
            aria-label={`Memory: use ${account.name} automatically`}
            className="relative mt-1 shrink-0 before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-['']"
            onCheckedChange={(next) => {
              // Switching on a use that can bill asks once; switching off never asks.
              if (next && billingCanCost(account.bills)) setAsking("bill");
              else void setPlace(next);
            }}
          />
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
        <p className="min-w-0 flex-1 basis-56 text-xs text-muted-foreground">
          {account.own ? (
            account.declares.serves.includes("chats") ? (
              <>
                Your agents find chats by keyword, and by meaning when that is switched on.{" "}
                <Link to="/admin/search" className="text-primary hover:underline">
                  Chat Index
                </Link>
              </>
            ) : (
              <>
                Keeps this instance's Memory Spaces.{" "}
                <Link to="/manage/memories" className="text-primary hover:underline">
                  Memories
                </Link>
              </>
            )
          ) : (
            <>
              <span className="font-medium text-foreground">Memory: {MEMORY_PLACE_WORDS[account.place]}.</span>{" "}
              {memoryPlaceLine(account.place, account)}{" "}
              {account.connected > 0 ? (
                <Link to="/manage/memories" className="text-primary hover:underline">
                  {account.connected === 1 ? "1 memory connected" : `${account.connected} memories connected`}
                </Link>
              ) : (
                "No memory connected yet."
              )}
            </>
          )}
        </p>
        {account.own ? null : (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {account.stepOpen ? (
              <Button type="button" size="sm" variant="secondary" onClick={onFinishStep} className="[@media(pointer:coarse)]:min-h-11">
                Say what it is used for
              </Button>
            ) : null}
            {account.connectsSpaces ? (
              <Button type="button" size="sm" onClick={onConnect} className="[@media(pointer:coarse)]:min-h-11">
                Connect a memory
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setAsking("remove")}
              className="text-muted-foreground [@media(pointer:coarse)]:min-h-11"
            >
              Remove
            </Button>
          </div>
        )}
      </div>
      {account.own ? null : (
        /* Its provider's own check, the one adding it made: it lists what the key can reach. */
        <AccountTestControl
          provider={account.provider}
          account={account.id}
          label={`Test ${account.name}`}
          className="-ml-2.5 mt-2 flex min-w-0 items-start gap-1"
        />
      )}
      <AlertDialog open={asking !== null} onOpenChange={(open) => (!open && !busy ? setAsking(null) : undefined)}>
        <AlertDialogContent>
          {asking === "bill" ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Use {account.name} automatically?</AlertDialogTitle>
                <AlertDialogDescription>
                  {memoryUseLine(account)} Each search{account.savesFromAgents ? " and each save" : ""} is billed per use by {account.providerName}.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy}>Keep it for when I pick it</AlertDialogCancel>
                <AlertDialogAction disabled={busy} onClick={() => void setPlace(true)}>
                  Use automatically
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          ) : (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Remove {account.name}?</AlertDialogTitle>
                <AlertDialogDescription>
                  {account.connected > 0
                    ? `Its ${account.connected === 1 ? "memory is" : `${account.connected} memories are`} disconnected from every project. `
                    : ""}
                  Nothing at {account.providerName} is deleted, and its key stays in the Vault until you remove it there.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
                <AlertDialogAction disabled={busy} onClick={() => void remove()}>
                  Remove
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}
