import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { MEANING_INDEX_STILL_USES, meaningIndexStillUsesRow, needsOkReason } from "@/components/routing-list/copy";
import { NeedsOkBadge } from "@/components/routing-list/NeedsOkAllow";
import type { RoutingPlace, RoutingRow } from "@/components/routing-list/types";
import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import type { RoutingKind } from "@/lib/provider-kinds";
import { listRowProviderTitle, unusableText } from "./purposes";

/**
 * A kind's lists, as the routing list draws them (the routing experience,
 * section 05, "A kind's page"). The rows, their order, their place and the
 * level that put them there are the runtime's answer (`models.purposes`); this
 * only turns each into the list's row and its words.
 */

export const PROVIDERS_PATH = "/admin/accounts";

/**
 * A row is drawn only when its provider has an account: connected, signed out, cooling or switched off. A provider
 * that was never connected (the runtime's `not-connected`) is no row, even one the operator placed before; it is
 * offered once, under the list, as the kind's "Add a ... provider" button (Frank, 2026-11-14: "Why are we showing models that have no
 * account?").
 */
export function hasAccount(row: PurposeListRow): boolean {
  const reason = row.reason as string | undefined;
  if (
    reason === "not-connected" ||
    reason === "not-used-in-arc" ||
    reason === "not_used_in_arc" ||
    row.verdict?.reason === "not_used_in_arc"
  ) {
    return false;
  }
  return true;
}

/** The rows a kind's page draws, both places, in the runtime's order, with the rows that have no account left out. */
export function shownListRows(lists: PurposeLists | undefined): Array<{ row: PurposeListRow; place: RoutingPlace }> {
  const of = (rows: PurposeListRow[] | undefined, place: RoutingPlace) =>
    (rows ?? []).filter(hasAccount).map((row) => ({ row, place }));
  return [...of(lists?.routable, "routable"), ...of(lists?.notRoutable, "notRoutable")];
}

/** What fixes a row that cannot serve: the reason in the operator's words and the way to its account. */
function fixOf(row: PurposeListRow): RoutingRow["fix"] {
  if (row.usable || row.ignored) return undefined;
  return {
    reason: unusableText(row.reason),
    action: (
      <Link to={PROVIDERS_PATH} className="underline underline-offset-2 hover:text-foreground">
        Open Accounts
      </Link>
    ),
  };
}

/** The quiet line under a row: why a lower row is only picked when its account decided it, or that the model is ignored. */
function noteOf(row: PurposeListRow, place: RoutingPlace): RoutingRow["note"] {
  if (row.ignored) {
    // A row that is a provider (web search, spoken replies) stands for the model it runs, which only that model's
    // information names.
    const way = row.id === undefined ? "Unignore it in the model's information." : "Ask your main assistant to stop ignoring it.";
    return `You've ignored ${row.name}. ${way}`;
  }
  if (place === "notRoutable" && row.decidedBy === "account") {
    return (
      <>
        Its account is used only when you pick it.{" "}
        <Link to={PROVIDERS_PATH} className="underline underline-offset-2 hover:text-foreground">
          Change it on Accounts
        </Link>
      </>
    );
  }
  if (place === "notRoutable" && meaningIndexStillUsesRow(row)) {
    return MEANING_INDEX_STILL_USES;
  }
  return undefined;
}

/** How the row bills, in the UI's words for the runtime's phrase. */
export function rowBilling(row: PurposeListRow): BillingPhrase | undefined {
  return billingPhraseFromWire(row.billing);
}

/** A provider that needs no account (the free Microsoft voice, a keyless search, a local model): it has no Accounts entry. */
export function needsNoAccount(row: PurposeListRow): boolean {
  return row.accountKind === undefined && rowBilling(row) === "free";
}

/**
 * One row of the routing list for a row of a kind's list. A row the runtime holds for the operator's OK (`needsOk`:
 * allowed, on an account that bills and was never allowed for the kind) is in the lower list with the badge and the
 * way to allow its account, which `allow` draws. `use` is what a page says the row is used for, before its account; a row
 * that needs no account then says the use alone, since its billing chip already says it is free.
 */
export function toRoutingRow(
  row: PurposeListRow,
  place: RoutingPlace,
  options: { kind?: RoutingKind; use?: string; allow?: (row: PurposeListRow) => ReactNode } = {},
): RoutingRow {
  const title = listRowProviderTitle(row);
  const billing = rowBilling(row);
  const provider = title !== row.name ? title : needsNoAccount(row) && !options.use ? "No account needed" : undefined;
  const account = [options.use, provider].filter(Boolean).join(" · ");
  if (row.needsOk && options.kind) {
    return {
      id: row.key,
      place,
      name: row.name,
      provider: row.provider,
      ...(account ? { account } : {}),
      ...(row.accountKind ? { accountKind: row.accountKind } : {}),
      ...(billing ? { billing } : {}),
      badges: <NeedsOkBadge />,
      note: (
        <span className="inline-flex flex-wrap items-center gap-x-2">
          <span data-needs-ok-reason>{needsOkReason(options.kind, Boolean(row.allowAccounts?.length))}</span>
          {options.allow?.(row)}
        </span>
      ),
      fix: fixOf(row),
    };
  }
  return {
    id: row.key,
    place,
    name: row.name,
    provider: row.provider,
    ...(account ? { account } : {}),
    ...(row.accountKind ? { accountKind: row.accountKind } : {}),
    ...(billing ? { billing } : {}),
    ...(row.ignored ? { muted: true } : {}),
    note: noteOf(row, place),
    fix: fixOf(row),
  };
}

/** The rows that answer now, first to last: the upper list's rows that can serve (the resolver's candidates). */
export function servingRows(lists: PurposeLists | undefined): PurposeListRow[] {
  return (lists?.routable ?? []).filter((row) => row.usable);
}
