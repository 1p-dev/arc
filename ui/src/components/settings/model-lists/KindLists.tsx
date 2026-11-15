import { useCallback, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { AddProviderButton } from "@/components/add-account/AddProviderButton";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { RoutingList } from "@/components/routing-list/RoutingList";
import type { RoutingMove, RoutingRow } from "@/components/routing-list/types";
import { Button } from "@/components/ui/button";
import { useGateway } from "@/gateway/hooks";
import {
  KindListsNeedConfirmation,
  resetKindLists,
  setKindOrder,
  setModelSwitch,
  type ListedKind,
} from "@/gateway/kindLists";
import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { writeForMove } from "./kind-moves";
import { hasAccount, rowBilling, servingRows, shownListRows, toRoutingRow } from "./kind-rows";
import { listRowProviderTitle, saveErrorText } from "./purposes";
import { RightNow } from "./RightNow";

/**
 * A kind's page body (the routing experience, section 05, "A kind's page"):
 * "Right now", then the one routing list every routing page draws, Agent
 * Models' list, with the line between what is used automatically and what is
 * used only when picked. The rows and their places are the runtime's answer
 * (`models.purposes`); a row whose provider was never connected is not drawn,
 * and the kind's "Add a ... provider" sits under the list instead, opening the
 * Add an account dialog on the kind's group (`AddProviderButton`).
 *
 * A move writes the kind's ORDER or one model's SWITCH, never both lists whole
 * (`kind-moves.ts`). Anything that can add to a bill asks once first. A bound
 * kind (embeddings) may be refused until the operator confirms a rebuild:
 * `confirmWrite` asks, and the same writes go again with the confirmation.
 */

type Props = {
  kind: ListedKind;
  lists: PurposeLists | undefined;
  /** True until the runtime has answered: the list holds its space, then a skeleton after 300 ms. */
  loading?: boolean;
  /** Ask `models.purposes` again, as after a write. */
  refresh: () => Promise<void>;
  /** What the rows are, for the toast on a failed save: "the decision models". */
  what: string;
  /** What the kind is used for, in the dialog that asks before a row can bill: "Making images". */
  use: string;
  /** Names the lists for assistive technology: "Image generation models". */
  label: string;
  automaticHint?: ReactNode;
  pickedHint?: ReactNode;
  automaticEmpty?: ReactNode;
  /** Draws "Right now" above the list. Default true. */
  rightNow?: boolean;
  /** What "Right now" says when no row used automatically can serve. */
  rightNowEmpty?: ReactNode;
  /** What a page adds in a row, before its billing chip (a voice model, "Built on this"). */
  renderControls?: (row: PurposeListRow) => ReactNode;
  /** What a page adds on a row's status line, under its name (a test's result). */
  renderStatus?: (row: PurposeListRow) => ReactNode;
  /** A write the runtime refuses until the operator confirms (embeddings). Answer whether they did. */
  confirmWrite?: (need: KindListsNeedConfirmation) => Promise<boolean>;
};

type Asking = { row: PurposeListRow; resolve: (yes: boolean) => void };

export function KindLists(props: Props) {
  const { kind, lists, refresh, what, confirmWrite } = props;
  const gateway = useGateway();
  // The rows as the operator left them, held until the runtime's answer has caught up.
  const [pending, setPending] = useState<RoutingRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);

  const shown = useMemo(() => shownListRows(lists), [lists]);
  const byKey = useMemo(() => new Map(shown.map((entry) => [entry.row.key, entry.row] as const)), [shown]);
  const rows = useMemo(() => pending ?? shown.map((entry) => toRoutingRow(entry.row, entry.place)), [pending, shown]);
  const anyHidden = useMemo(
    () => [...(lists?.routable ?? []), ...(lists?.notRoutable ?? [])].some((row) => !hasAccount(row)),
    [lists],
  );

  const write = useCallback(
    async (run: (confirmRebuild?: true) => Promise<void>) => {
      setBusy(true);
      try {
        try {
          await run();
        } catch (err) {
          if (!(err instanceof KindListsNeedConfirmation) || !confirmWrite) throw err;
          // The runtime wants the operator's say first: ask, and send the same writes again only on a yes.
          if (!(await confirmWrite(err))) return;
          await run(true);
        }
        await refresh();
      } catch (err) {
        toast.error(saveErrorText(what, err));
      } finally {
        setPending(null);
        setBusy(false);
      }
    },
    [confirmWrite, refresh, what],
  );

  const askBilling = useCallback((row: PurposeListRow) => new Promise<boolean>((resolve) => setAsking({ row, resolve })), []);
  const answer = (yes: boolean) => {
    asking?.resolve(yes);
    setAsking(null);
  };

  const onChange = async (next: RoutingRow[], move: RoutingMove) => {
    const row = byKey.get(move.id);
    if (!row) return;
    const planned = writeForMove(move, next, row);
    if (planned.write === "none") return;
    if (planned.write === "switch" && planned.asks && !(await askBilling(row))) return;
    setPending(next);
    const options = (confirmRebuild?: true) => (confirmRebuild ? { confirmRebuild } : {});
    await write(async (confirmRebuild) => {
      if (planned.write === "switch") {
        await setModelSwitch(gateway, kind, planned.key, planned.modelSwitch, options(confirmRebuild));
      }
      if (planned.order) await setKindOrder(gateway, kind, planned.order, options(confirmRebuild));
    });
  };

  const resetAction = lists?.customised ? (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="[@media(pointer:coarse)]:min-h-11"
      disabled={busy}
      onClick={() => void write((confirmRebuild) => resetKindLists(gateway, kind, confirmRebuild ? { confirmRebuild } : {}))}
    >
      Reset the order
    </Button>
  ) : undefined;

  const footer =
    anyHidden || shown.length === 0 ? (
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm text-muted-foreground" data-add-provider>
        <p>More models come with providers you have not connected.</p>
        <AddProviderButton kind={kind} onChanged={() => void refresh()} />
      </div>
    ) : undefined;

  // A page draws its additions from the runtime's row, not the list's.
  const withSource = (render: ((row: PurposeListRow) => ReactNode) | undefined) =>
    render
      ? (row: RoutingRow) => {
          const source = byKey.get(row.id);
          return source ? render(source) : null;
        }
      : undefined;

  const asked = asking?.row;
  const askedPhrase = asked ? rowBilling(asked) : undefined;
  return (
    <div className="space-y-6" data-kind-lists={kind}>
      {props.rightNow === false || props.loading ? null : <RightNow serving={servingRows(lists)} empty={props.rightNowEmpty} />}
      <RoutingList
        rows={rows}
        onChange={(next, move) => void onChange(next, move)}
        loading={props.loading}
        disabled={busy}
        label={props.label}
        automaticHint={props.automaticHint}
        pickedHint={props.pickedHint}
        automaticEmpty={props.automaticEmpty}
        automaticAction={resetAction}
        renderControls={withSource(props.renderControls)}
        renderStatus={withSource(props.renderStatus)}
        footer={footer}
      />
      {asked && (askedPhrase === "pay_per_use" || askedPhrase === "plan_can_cost_extra") ? (
        <BillingConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : answer(false))}
          biller={listRowProviderTitle(asked)}
          phrase={askedPhrase}
          uses={[{ label: `${asked.name}, for ${props.use.toLowerCase()}` }]}
          onConfirm={() => answer(true)}
        />
      ) : null}
    </div>
  );
}
