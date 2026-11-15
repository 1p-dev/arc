import { Link } from "react-router-dom";
import type { RoutingPlace, RoutingRow } from "@/components/routing-list/types";
import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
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
  return row.reason !== "not-connected";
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
  if (row.ignored) return "Ignored, so it is skipped wherever it is listed. Unignore it in the model's information.";
  if (place === "notRoutable" && row.decidedBy === "account") {
    return (
      <>
        Its account is off for this use.{" "}
        <Link to={PROVIDERS_PATH} className="underline underline-offset-2 hover:text-foreground">
          Change it on Accounts
        </Link>
      </>
    );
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

/** Where a row's account is on the Accounts page: its provider's first connection, opened and in view, or the page. */
export function accountPath(accounts: ProviderAccountsMap | null | undefined, provider: string): string {
  const id = accounts?.profileIdsByProvider?.[provider.toLowerCase()]?.[0];
  return id ? `${PROVIDERS_PATH}?account=${encodeURIComponent(id)}` : PROVIDERS_PATH;
}

/** One row of the routing list for a row of a kind's list. */
export function toRoutingRow(row: PurposeListRow, place: RoutingPlace): RoutingRow {
  const title = listRowProviderTitle(row);
  const billing = rowBilling(row);
  const keyless = needsNoAccount(row);
  return {
    id: row.key,
    place,
    name: row.name,
    provider: row.provider,
    ...(title !== row.name ? { account: title } : keyless ? { account: "No account needed" } : {}),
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
