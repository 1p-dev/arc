/**
 * The record on a harness session's row of whether a person named the account in its model (`SessionAcpMeta.modelAccount`):
 * made at the session's start, or at its next turn when it has none, and good only for the model it was made for.
 */

import type { SessionAcpMeta } from "../config/sessions/types.js";

/** The record as the row holds it for the model it is on; undefined when it has none for that model. */
export function modelAccountRecordOf(
  meta: Pick<SessionAcpMeta, "modelAccount" | "runtimeOptions"> | undefined,
): SessionAcpMeta["modelAccount"] {
  const record = meta?.modelAccount;
  return record && record.model === meta?.runtimeOptions?.model ? record : undefined;
}

/** The field for a row rebuilt field by field on the same model. */
export function carryModelAccount(
  base: Pick<SessionAcpMeta, "modelAccount" | "runtimeOptions"> | undefined,
): Pick<SessionAcpMeta, "modelAccount"> {
  const record = modelAccountRecordOf(base);
  return record ? { modelAccount: record } : {};
}
