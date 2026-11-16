import { useState, type ReactNode } from "react";
import { displayModelName, resolveProviderFamily } from "@/components/modelProviders";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { chatModelBilling, chatModelKey, switchAsks, type ChatModelRow, type ChatModelSwitch } from "@/lib/chatModelSwitches";

type Pending = { model: ChatModelRow; value: ChatModelSwitch; then: () => void };

export interface SwitchAsking {
  /**
   * Write a model's switch for chat, then call `then`. A write that turns a model that can bill on (`turnsOn`, the
   * default) asks first.
   */
  run: (model: ChatModelRow, value: ChatModelSwitch, then?: () => void, turnsOn?: boolean) => void;
  /** The one question, for the caller to draw. Closed until a write asks. */
  dialog: ReactNode;
  /** A write is in flight. */
  writing: boolean;
}

/**
 * One chat model's switch, written the way every place on Agent Models writes
 * it (the routing experience, section 05, "Anything that can bill asks once"):
 * a model's switch on its own, a model added to the default order, a model
 * dragged into it. Allowing a model whose phrase can bill, or is unknown,
 * opens the shared dialog, and nothing is written until the operator says yes.
 */
export function useSwitchAsking(onSetSwitch?: (modelKey: string, value: ChatModelSwitch) => Promise<boolean>): SwitchAsking {
  const [pending, setPending] = useState<Pending | null>(null);
  const [writing, setWriting] = useState(false);

  const write = async ({ model, value, then }: Pending) => {
    if (!onSetSwitch) return;
    setWriting(true);
    try {
      if (await onSetSwitch(chatModelKey(model), value)) then();
    } finally {
      setWriting(false);
    }
  };

  const run = (model: ChatModelRow, value: ChatModelSwitch, then: () => void = () => undefined, turnsOn = true) => {
    if (switchAsks(value, chatModelBilling(model), turnsOn)) setPending({ model, value, then });
    else void write({ model, value, then });
  };

  const phrase = chatModelBilling(pending?.model);
  const dialog = (
    <BillingConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) setPending(null);
      }}
      biller={pending ? resolveProviderFamily(pending.model.provider).label : ""}
      // A phrase this build does not know asks as one that bills per use.
      phrase={phrase === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use"}
      uses={[{ label: pending ? `${displayModelName(pending.model)} for chat, by itself and as a fallback` : "" }]}
      confirmLabel="Allow for chat"
      onConfirm={() => {
        const asked = pending;
        setPending(null);
        if (asked) void write(asked);
      }}
    />
  );
  return { run, dialog, writing };
}
