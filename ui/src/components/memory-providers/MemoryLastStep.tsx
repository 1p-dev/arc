import { useState, type ReactNode } from "react";
import { FRAME_SCROLLER } from "@/components/add-account/frame";
import { UsedForList, UsedForRowLine } from "@/components/settings/used-for/UsedForRows";
import { billingUsesLine, LAST_STEP_AUTOMATIC } from "@/components/settings/used-for/usedForWords";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useGateway } from "@/gateway/hooks";
import { memoryAccountsApi, useRefreshMemoryAccounts, type MemoryAccount } from "@/gateway/memoryAccountsApi";
import { billingCanCost } from "@/lib/billingPhrase";
import { memoryKeptAt, memoryLeavesLine, memoryUseLine } from "@/lib/memory-providers";

/**
 * The last step of adding a memory account, the same step every account has
 * (routing experience, section 05): what it will be used for, how it bills,
 * and a switch. A memory account has one use, Memory. One that can bill was
 * added as "only when you pick it", so nothing is used by itself until the
 * operator chooses: "Use automatically" always turns it on, whatever the switch
 * shows (the buttons decide, so the words never surprise), with a line above
 * the buttons saying that one use bills per use, and "Use it only when I pick
 * it" keeps it where it is. Closing early writes nothing, so the account's row
 * offers this step again. One that bills nothing is used automatically already
 * and has only "Use automatically".
 */
export function MemoryLastStep({
  account,
  onFinished,
  close,
}: {
  account: MemoryAccount;
  onFinished: () => void;
  /** The dialog's close button, beside the title. */
  close?: ReactNode;
}) {
  const gateway = useGateway();
  const refreshAccounts = useRefreshMemoryAccounts();
  const canBill = billingCanCost(account.bills);
  // On where no plan covers Memory, which is always. The switch is a preview: the two buttons decide.
  const [on, setOn] = useState(true);
  const [saving, setSaving] = useState<"done" | "picked" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const leaves = memoryLeavesLine(account);

  const confirm = async (which: "done" | "picked") => {
    setSaving(which);
    setError(null);
    try {
      await memoryAccountsApi.setPlace(gateway, {
        id: account.id,
        place: which === "done" ? "automatic" : "when-picked",
        confirm: true,
      });
      refreshAccounts();
      onFinished();
    } catch (err) {
      setSaving(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-memory-last-step={account.id}>
      <div className="flex shrink-0 items-start justify-between gap-4 px-[var(--add-account-gutter,1.5rem)] pt-5">
        <DialogHeader className="min-w-0 space-y-2 text-left">
          <DialogTitle className="text-xl font-semibold leading-8">{account.name} is connected</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-1.5 text-sm text-muted-foreground">
              <p>Here is what it will be used for.</p>
              {canBill ? (
                <p>
                  Player One only uses by itself what you already pay for. {account.providerName} bills per use, so
                  nothing here is used until you choose below.
                </p>
              ) : null}
            </div>
          </DialogDescription>
        </DialogHeader>
        {close}
      </div>
      <div className={`min-h-0 flex-1 space-y-4 px-[var(--add-account-gutter,1.5rem)] py-5 ${FRAME_SCROLLER}`}>
        <UsedForList label={`What ${account.name} will be used for`}>
          <UsedForRowLine
            row={{ kind: "memory", phrase: account.bills }}
            on={on}
            accountName={account.name}
            note={on ? memoryUseLine(account) : "Off: its memories are used only when a search names them."}
            disabled={saving !== null || !canBill}
            onChange={setOn}
          />
        </UsedForList>
        <div className="space-y-1 text-xs text-muted-foreground">
          <p>{memoryKeptAt(account)}</p>
          {leaves ? <p>{leaves}</p> : null}
          <p>Any space you did not connect can be connected later, from its row on the Accounts page or from the Memories page.</p>
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {canBill ? (
        <p aria-live="polite" className="shrink-0 px-[var(--add-account-gutter,1.5rem)] pb-3 text-sm text-muted-foreground">
          {billingUsesLine(1, false)}
        </p>
      ) : null}
      <DialogFooter className="shrink-0 gap-2 px-[var(--add-account-gutter,1.5rem)] pb-5 pt-1 sm:gap-0">
        {canBill ? (
          <Button
            type="button"
            variant="outline"
            className="[@media(pointer:coarse)]:min-h-11"
            disabled={saving !== null}
            onClick={() => void confirm("picked")}
          >
            {saving === "picked" ? "Saving…" : "Use it only when I pick it"}
          </Button>
        ) : null}
        <Button
          type="button"
          className="[@media(pointer:coarse)]:min-h-11"
          disabled={saving !== null}
          onClick={() => (canBill ? void confirm("done") : onFinished())}
        >
          {saving === "done" ? "Saving…" : LAST_STEP_AUTOMATIC}
        </Button>
      </DialogFooter>
    </div>
  );
}
