import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { resolveProviderFamily } from "@/components/modelProviders";
import { RoutableLists } from "@/components/RoutableLists";
import { Button } from "@/components/ui/button";
import { useGateway } from "@/gateway/hooks";
import { resetKindLists, setKindLists, type ListedKind } from "@/gateway/kindLists";
import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { availabilityPresentation, availabilityToneClasses, UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import type { RoutableListsValue } from "@/lib/routableListMove";
import { cn } from "@/lib/utils";
import { saveErrorText, unusableText } from "./purposes";

/**
 * The two lists of a kind that is not chat, drawn once for the Decision Models
 * and Web Search pages (routable model lists plan, phase 4). The order of the
 * upper list is the order a call picks in: the first row that can serve, and
 * the next when it fails. The lower list is never picked by itself, and still
 * works when a call names it. A page gives the rows' lists from
 * `models.purposes` and what it adds under a row (a Test button); this writes
 * both lists whole through `routing.kind.set`, and a reset returns the order to
 * the catalogue's. A row that cannot serve stays in its list, greyed with the
 * reason: this is a configuration surface, so the grey informs and never blocks.
 */

type Item = { id: string; row: PurposeListRow };

const IGNORED_CHIP = availabilityPresentation(
  { state: "unavailable", level: "model", reason: "model_ignored", source: "operator" },
  0,
)?.chip;

function toItems(rows: PurposeListRow[]): Item[] {
  return rows.map((row) => ({ id: row.key, row }));
}

/** The provider's name beside a row: the catalogue's label for it. */
export function listRowProviderTitle(row: PurposeListRow): string {
  return row.label ?? resolveProviderFamily(row.provider).label;
}

type Props = {
  kind: ListedKind;
  lists: PurposeLists | undefined;
  /** Ask `models.purposes` again, as after a write. */
  refresh: () => Promise<void>;
  /** What the rows are, for the toast on a failed save: "the decision models". */
  what: string;
  routableHint: ReactNode;
  notRoutableHint: ReactNode;
  routableEmpty?: ReactNode;
  /** Something under a row, such as a Test button and its result. */
  renderFooter?: (row: PurposeListRow) => ReactNode;
};

export function KindLists({ kind, lists, refresh, what, routableHint, notRoutableHint, routableEmpty, renderFooter }: Props) {
  const gateway = useGateway();
  // The lists as the operator left them, held until the runtime's answer has caught up.
  const [pending, setPending] = useState<RoutableListsValue<Item> | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = useMemo<RoutableListsValue<Item>>(
    () => pending ?? { routable: toItems(lists?.routable ?? []), notRoutable: toItems(lists?.notRoutable ?? []) },
    [pending, lists],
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

  const onChange = useCallback(
    (next: RoutableListsValue<Item>) => {
      setPending(next);
      void write(() =>
        setKindLists(gateway, kind, {
          routable: next.routable.map((item) => item.id),
          notRoutable: next.notRoutable.map((item) => item.id),
        }),
      );
    },
    [gateway, kind, write],
  );

  return (
    <div className="space-y-3">
      {lists?.customised ? (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void write(() => resetKindLists(gateway, kind))}
          >
            Reset to the default order
          </Button>
        </div>
      ) : null}
      <RoutableLists
        routable={shown.routable}
        notRoutable={shown.notRoutable}
        onChange={onChange}
        getLabel={(item) => `${item.row.name}, ${listRowProviderTitle(item.row)}`}
        disabled={busy}
        routableHint={routableHint}
        notRoutableHint={notRoutableHint}
        routableEmpty={routableEmpty}
        rowClassName={(item) => (item.row.usable ? undefined : UNAVAILABLE_CONFIG_ROW_CLASSES)}
        renderFooter={renderFooter ? (item) => renderFooter(item.row) : undefined}
        renderRow={(item) => <ListRow row={item.row} />}
      />
    </div>
  );
}

function ListRow({ row }: { row: PurposeListRow }) {
  const family = resolveProviderFamily(row.provider);
  const title = listRowProviderTitle(row);
  return (
    <div className="flex min-w-0 flex-col gap-0.5" data-list-row={row.key}>
      <div className="flex flex-wrap items-center gap-1.5 text-sm">
        {family.logo ? <img src={family.logo} alt="" className="h-4 w-4 shrink-0 rounded-sm" /> : null}
        <span className="font-medium">{row.name}</span>
        {title !== row.name ? <span className="text-xs text-muted-foreground">{title}</span> : null}
        <AccountKindLabel kind={row.accountKind} />
        {row.ignored && IGNORED_CHIP ? (
          <span
            title={IGNORED_CHIP.title}
            className={cn("rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none", availabilityToneClasses(IGNORED_CHIP.tone))}
          >
            {IGNORED_CHIP.text}
          </span>
        ) : null}
      </div>
      {row.usable || row.ignored ? null : (
        <p className="text-xs text-muted-foreground">
          {unusableText(row.reason)}{" "}
          <Link to="/admin/providers" className="underline underline-offset-2 hover:text-foreground">
            Providers
          </Link>
        </p>
      )}
    </div>
  );
}
