import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, RefreshCw, ShieldOff } from "lucide-react";
import { toast } from "sonner";
import { AddProviderButton } from "@/components/add-account/AddProviderButton";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { NeedsOkAllow } from "@/components/routing-list/NeedsOkAllow";
import { purposeInSentence } from "@/components/routing-list/copy";
import { RoutingList } from "@/components/routing-list/RoutingList";
import type { RoutingMove, RoutingRow } from "@/components/routing-list/types";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { resetKindLists, setKindOrder, setModelSwitch, type ListedKind, type ModelSwitch } from "@/gateway/kindLists";
import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { billingCanCost } from "@/lib/billingPhrase";
import { accountsToAsk } from "@/lib/coveredAccounts";
import { cn } from "@/lib/utils";
import { writeForMove } from "./kind-moves";
import { useKindOffInPool } from "./kind-pool";
import { hasAccount, rowBilling, servingRows, shownListRows, toRoutingRow } from "./kind-rows";
import { listRowProviderTitle, saveErrorText } from "./purposes";
import { KindRowOptions } from "./KindRowOptions";
import { RightNow } from "./RightNow";
import { TurnedOffRows } from "./TurnedOffRows";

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
 * (`kind-moves.ts`). Anything that can add to a bill asks once first. A row's
 * move across the line is in its options (`KindRowOptions`), with the way to
 * its account and Turn off for this kind, in place of the button Agent Models'
 * rows keep. The rows turned off sit at the foot, collapsed (`TurnedOffRows`),
 * each with Turn back on.
 */

type Props = {
  kind: ListedKind;
  lists: PurposeLists | undefined;
  /** True until the runtime has answered: the list holds its space, then a skeleton after 300 ms. */
  loading?: boolean;
  /** Optional probe/load error to show with a Retry button. */
  error?: string | null;
  /** Ask `models.purposes` again, as after a write. */
  refresh: () => Promise<void>;
  /** What the rows are, for the toast on a failed save: "the decision models". */
  what: string;
  /** What the kind is used for, in the dialog that asks before a row can bill: "Making images". */
  use: string;
  /** Names the lists for assistive technology: "Image generation models". */
  label: string;
  automaticHeading?: ReactNode;
  automaticHint?: ReactNode;
  pickedHeading?: ReactNode;
  pickedHint?: ReactNode;
  automaticEmpty?: ReactNode;
  /** False where the order decides nothing (the services allowed on calls): no grip, no rank, only the switches. */
  ordered?: boolean;
  /** Drawn inside a row that has opened, on that row's surface, rather than as a page's own list. */
  flush?: boolean;
  /** Draws "Right now" above the list. Default true. */
  rightNow?: boolean;
  /** What "Right now" says when no row used automatically can serve. */
  rightNowEmpty?: ReactNode;
  /** What a row is used for, in a few words under its name, before its account. A function that stays the same. */
  rowUse?: (row: PurposeListRow) => string | undefined;
  /** What else stops when a row is turned off, for its options to say before it is pressed. */
  turnOffNote?: (row: PurposeListRow) => string | undefined;
  /** What a page adds in a row, before its billing chip (a voice model, a Test button). */
  renderControls?: (row: PurposeListRow) => ReactNode;
  /** What a page adds on a row's status line, under its name (a test's result). */
  renderStatus?: (row: PurposeListRow) => ReactNode;
};

type Asking = { row: PurposeListRow; modelSwitch: ModelSwitch; cancelLabel?: string; resolve: (yes: boolean) => void };

type UndoToastEntry = {
  id: string | number;
  key: string;
  targetSwitch: ModelSwitch;
  fallbackRow: PurposeListRow;
};

/** Both Turn back on and Undo ask once before restoring "always" on a model that can add to a bill. */
function restoreNeedsConfirm(targetSwitch: ModelSwitch, row: PurposeListRow): boolean {
  return targetSwitch === "always" && (billingCanCost(rowBilling(row)) || accountsToAsk(targetSwitch, row) !== undefined);
}

function findLiveRow(current: PurposeLists | undefined, key: string): PurposeListRow | undefined {
  if (!current) return undefined;
  return (
    current.off?.find((row) => row.key === key) ??
    current.routable?.find((row) => row.key === key) ??
    current.notRoutable?.find((row) => row.key === key)
  );
}

export function KindLists(props: Props) {
  const { kind, lists, refresh, what, ordered = true, flush = false, rowUse } = props;
  const gateway = useGateway();
  const offInPool = useKindOffInPool()(kind);
  const poolDisabled = offInPool !== undefined;
  // The rows as the operator left them, held until the runtime's answer has caught up.
  const [pending, setPending] = useState<RoutingRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);

  const shown = useMemo(() => shownListRows(lists), [lists]);
  const routableWithAccount = useMemo(() => (lists?.routable ?? []).filter(hasAccount), [lists]);
  const serving = useMemo(() => servingRows(lists), [lists]);
  const allAccountsCooling =
    !poolDisabled &&
    serving.length === 0 &&
    routableWithAccount.length > 0 &&
    routableWithAccount.every((row) => !row.usable && row.reason === "unavailable");
  const byKey = useMemo(() => new Map(shown.map((entry) => [entry.row.key, entry.row] as const)), [shown]);
  // A row held for the operator's OK offers Allow, which asks once and writes its account's place for the kind.
  const rows = useMemo(
    () =>
      pending ??
      shown.map((entry) =>
        toRoutingRow(entry.row, entry.place, {
          kind,
          use: rowUse?.(entry.row),
          allow: (row) => (
            <NeedsOkAllow
              kind={kind}
              profileId={row.needsOkAccount}
              biller={listRowProviderTitle(row)}
              name={row.name}
              phrase={rowBilling(row)}
              allowModel={
                row.allowAccounts?.length
                  ? {
                      accounts: row.allowAccounts,
                      write: () => setModelSwitch(gateway, kind, row.key, "always", row.allowAccounts),
                    }
                  : undefined
              }
              onAllowed={refresh}
            />
          ),
        }),
      ),
    [pending, shown, kind, refresh, rowUse, gateway],
  );
  const anyHidden = useMemo(
    () => [...(lists?.routable ?? []), ...(lists?.notRoutable ?? [])].some((row) => !hasAccount(row)),
    [lists],
  );

  const write = useCallback(
    async (run: () => Promise<void>) => {
      setBusy(true);
      try {
        await run();
        await refresh();
      } catch (err) {
        toast.error(saveErrorText(what, err));
      } finally {
        setPending(null);
        setBusy(false);
      }
    },
    [refresh, what],
  );

  const askBilling = useCallback(
    (row: PurposeListRow, modelSwitch: ModelSwitch, cancelLabel?: string) =>
      new Promise<boolean>((resolve) => setAsking({ row, modelSwitch, cancelLabel, resolve })),
    [],
  );
  const answer = (yes: boolean) => {
    asking?.resolve(yes);
    setAsking(null);
  };

  const mountedRef = useRef(true);
  const currentKindRef = useRef(kind);
  currentKindRef.current = kind;
  const latestListsRef = useRef<PurposeLists | undefined>(lists);
  latestListsRef.current = lists;
  const listsByKindRef = useRef(new Map<ListedKind, PurposeLists | undefined>());
  listsByKindRef.current.set(kind, lists);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const askingRef = useRef<Asking | null>(asking);
  askingRef.current = asking;
  const undoToastsRef = useRef<UndoToastEntry[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const restoreRow = useCallback(
    async (row: PurposeListRow, targetSwitch: ModelSwitch) => {
      if (restoreNeedsConfirm(targetSwitch, row)) {
        const yes = await askBilling(row, targetSwitch, "Leave it turned off");
        if (!yes) return;
      }
      // The accounts as they were when it was asked: one switched on since gets no yes from this answer.
      await write(() => setModelSwitch(gateway, kind, row.key, targetSwitch, accountsToAsk(targetSwitch, row)));
    },
    [askBilling, gateway, kind, write],
  );
  const restoreRowRef = useRef(restoreRow);
  restoreRowRef.current = restoreRow;

  // Close any open billing prompt or Undo toast that would have to ask when leaving this page or switching kind.
  useEffect(() => {
    const effectKind = kind;
    return () => {
      if (askingRef.current) {
        askingRef.current.resolve(false);
        setAsking(null);
      }
      const tracked = undoToastsRef.current;
      undoToastsRef.current = [];
      // Judge by the outgoing kind's lists so shared row keys across kinds use the right rows.
      const outgoingLists = listsByKindRef.current.get(effectKind);
      for (const entry of tracked) {
        const liveRow = findLiveRow(outgoingLists, entry.key) ?? entry.fallbackRow;
        if (restoreNeedsConfirm(entry.targetSwitch, liveRow)) {
          toast.dismiss?.(entry.id);
        }
      }
    };
  }, [kind]);

  const onChange = async (next: RoutingRow[], move: RoutingMove) => {
    const row = byKey.get(move.id);
    if (!row) return;
    const planned = writeForMove(move, next, row);
    if (planned.write === "none") return;
    if (planned.write === "switch" && planned.asks && !(await askBilling(row, planned.modelSwitch))) return;
    setPending(next);
    await write(async () => {
      if (planned.write === "switch") {
        const asked = accountsToAsk(planned.modelSwitch, row);
        await setModelSwitch(gateway, kind, planned.key, planned.modelSwitch, asked);
      }
      if (planned.order) await setKindOrder(gateway, kind, planned.order);
    });
  };

  // Turning a row off asks nothing (it can only stop a use, never start a bill) and says so, with an Undo that puts
  // back the row's own switch, as the runtime sent it (none: it follows its account again). Turning one back on puts
  // back the switch it had when it was turned off (`offFrom`; none: it follows its account), so it returns to the
  // place it had, its place in the order too while the order still holds it. Both Turn back on and Undo ask once first
  // when restoring "always" on a row that can bill.
  const turnOff = (row: PurposeListRow) => {
    const originKind = kind;
    const targetSwitch: ModelSwitch = row.switch ?? null;
    void write(async () => {
      await setModelSwitch(gateway, originKind, row.key, "off");
      const pageStillHere = mountedRef.current && currentKindRef.current === originKind;
      const originLists = pageStillHere ? latestListsRef.current : listsByKindRef.current.get(originKind);
      const currentRow = findLiveRow(originLists, row.key) ?? row;
      const message = `${row.name} is turned off for ${purposeInSentence(props.use)}`;
      // Decide before showing: if the page has left or changed kind and Undo would ask, show the message without Undo.
      if (!pageStillHere && restoreNeedsConfirm(targetSwitch, currentRow)) {
        toast(message);
        return;
      }
      const toastId = toast(message, {
        action: {
          label: "Undo",
          onClick: () => {
            if (mountedRef.current && currentKindRef.current === originKind) {
              const liveRow = findLiveRow(latestListsRef.current, row.key) ?? row;
              void restoreRowRef.current(liveRow, targetSwitch);
              return;
            }
            const lastRow = findLiveRow(listsByKindRef.current.get(originKind), row.key) ?? row;
            if (restoreNeedsConfirm(targetSwitch, lastRow)) {
              return;
            }
            void setModelSwitch(gateway, originKind, row.key, targetSwitch)
              .then(() => refreshRef.current())
              .catch((err) => {
                toast.error(saveErrorText(what, err));
              });
          },
        },
      });
      if (toastId !== undefined && toastId !== null && pageStillHere) {
        undoToastsRef.current.push({ id: toastId, key: row.key, targetSwitch, fallbackRow: row });
      }
    });
  };
  const turnBackOn = (row: PurposeListRow) => void restoreRow(row, row.offFrom ?? null);

  const resetAction = lists?.customised ? (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="[@media(pointer:coarse)]:min-h-11"
      disabled={busy}
      onClick={() => void write(() => resetKindLists(gateway, kind))}
    >
      {ordered ? "Reset the order" : "Reset"}
    </Button>
  ) : undefined;

  const footer =
    anyHidden || shown.length === 0 ? (
      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm text-muted-foreground",
          flush && "px-5",
        )}
        data-add-provider
      >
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
  // A yes for the model itself is asked as it bills there, whatever another account makes of the row.
  const askedPhrase = !asked || !asking ? undefined : accountsToAsk(asking.modelSwitch, asked) ? "pay_per_use" : rowBilling(asked);
  const effectiveRightNowEmpty = poolDisabled
    ? `Nothing answers right now — ${props.use.toLowerCase()} is switched off for ${offInPool}. Re-enable it in Accounts & Pools.`
    : allAccountsCooling
      ? "Nothing answers right now — all accounts for these models are cooling or temporarily unavailable."
      : props.rightNowEmpty;
  return (
    <div className={flush ? "space-y-4 py-4" : "space-y-6"} data-kind-lists={kind}>
      {props.error ? (
        <Notice role="alert" tone="danger" accent data-kind-error className={flush ? "mx-5" : undefined}>
          <AlertCircle aria-hidden="true" />
          <NoticeText>{props.error}</NoticeText>
          <NoticeEnd>
            <Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}
      {poolDisabled ? (
        <Notice role="status" tone="warning" accent data-kind-pool-disabled className={flush ? "mx-5" : undefined}>
          <ShieldOff aria-hidden="true" />
          <NoticeText>
            {props.use} is switched off for {offInPool}. Models here will not run
            automatically until it is turned back on.
          </NoticeText>
          <NoticeEnd>
            <Button asChild size="sm" variant="outline">
              <Link to="/admin/accounts">Open Accounts &amp; Pools</Link>
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}
      {props.rightNow === false || props.loading ? null : (
        <RightNow serving={poolDisabled ? [] : serving} empty={effectiveRightNowEmpty} />
      )}
      <RoutingList
        rows={rows}
        onChange={(next, move) => void onChange(next, move)}
        loading={props.loading}
        disabled={busy}
        label={props.label}
        ordered={ordered}
        flush={flush}
        automaticHeading={props.automaticHeading}
        automaticHint={props.automaticHint}
        pickedHeading={props.pickedHeading}
        pickedHint={props.pickedHint}
        automaticEmpty={props.automaticEmpty}
        automaticAction={resetAction}
        renderControls={withSource(props.renderControls)}
        renderStatus={withSource(props.renderStatus)}
        renderOptions={(row, _context, moves) => {
          const source = byKey.get(row.id);
          return source ? (
            <KindRowOptions
              row={source}
              place={row.place}
              use={props.use}
              onAcross={moves.across}
              onTurnOff={() => turnOff(source)}
              turnOffNote={props.turnOffNote?.(source)}
              disabled={busy}
            />
          ) : null;
        }}
        footer={footer}
      />
      {props.loading ? null : (
        // Every row turned off is drawn, its provider connected or not, so none is out of reach of Turn back on.
        <div className={cn(flush && "px-5", !lists?.off?.length && "hidden")}>
          <TurnedOffRows rows={lists?.off ?? []} use={props.use} onTurnBackOn={turnBackOn} disabled={busy} />
        </div>
      )}
      {asked && (askedPhrase === "pay_per_use" || askedPhrase === "plan_can_cost_extra") ? (
        <BillingConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : answer(false))}
          biller={listRowProviderTitle(asked)}
          phrase={askedPhrase}
          uses={[{ label: `${asked.name}, for ${props.use.toLowerCase()}` }]}
          accounts={asking ? accountsToAsk(asking.modelSwitch, asked) : undefined}
          copy={asking?.cancelLabel ? { cancelLabel: asking.cancelLabel } : undefined}
          onConfirm={() => answer(true)}
        />
      ) : null}
    </div>
  );
}
