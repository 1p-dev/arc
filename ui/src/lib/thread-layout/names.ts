/**
 * Whose name draws over a message. In compact and hide (`MODE_RULES.hideObviousNames`), the operator's own words and
 * the chat's own agent's replies never show a name, whoever else takes part (D-f4ec315b9104). Only other participants'
 * names show, on their own messages. Show mode is unchanged.
 */
import type { LayoutRow } from "./types";

function custom(row: LayoutRow): Record<string, unknown> {
  return row.metadata?.custom ?? {};
}

/**
 * A user row from someone other than the operator: a person or agent from outside this installation, a caller, a local
 * source, a trusted contact, or another session of this one (a harness peer's post, a `sessions_send` with no record of
 * its own).
 */
export function isOutsider(row: LayoutRow): boolean {
  const meta = custom(row);
  const fromContact = (meta.teamChat as { fromContact?: unknown } | undefined)?.fromContact;
  return Boolean(meta.remotePeer || meta.caller || meta.localSource || meta.interSession || fromContact);
}

/**
 * A user row that is the operator's own words, with nothing in its provenance that says otherwise: the bubble the thread
 * draws with a footer under it. Whether it does is for the thread to say (`LayoutRow.hasFooter`): a task card or a
 * restart notice is a user row too.
 */
export function isOperatorBubble(row: LayoutRow): boolean {
  const meta = custom(row);
  return row.role === "user" && !isOutsider(row) && !meta.teamChat && !meta.system && row.hasFooter !== false;
}
