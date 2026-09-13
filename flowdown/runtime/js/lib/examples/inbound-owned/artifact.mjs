import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { normaliseInbound } from "flowdown-runtime/inbound";
import { useState } from "flowdown-runtime/state";
import { fileReference, filedRecord, inboundDedupeKey } from "./business-logic.mjs";

export const defaultConfig = {
  logLevel: "info",
  ledgerName: "receipts",
};

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  // The message is read through normaliseInbound, never by walking the
  // payload: the envelope's shape differs per channel and moves under a flow
  // that digs through it itself. That half of the rule holds whether or not a
  // model is involved.
  const inbound = normaliseInbound(rt);
  await rt.log("info", "inbound_owned_woke", { reason: rt.reason });

  if (!inbound.ok) {
    await rt.log("error", "malformed_trigger", { reason: inbound.reason });
    return rt.result({ ok: false, code: "MALFORMED_TRIGGER", routeKind: "malformed", reason: inbound.reason });
  }

  // The claim is per message, not per run, so the ledger still matters: a
  // redelivered mail is claimed again and would otherwise be filed twice.
  const ledger = useState(rt, "inbound-owned").ledger(config.ledgerName);
  const dedupeKey = inboundDedupeKey(inbound);
  if (ledger.has(dedupeKey)) {
    await rt.log("info", "duplicate_ignored", { dedupeKey });
    return rt.result({ ok: true, code: "already_filed", routeKind: "duplicate", duplicate: true });
  }

  // There is no model in this flow and nothing for one to read. Every field
  // the record needs is on the normalised message, so the decision is the
  // record itself. A flow that answered the sender would need the router here;
  // this one answers nobody.
  const reference = fileReference(dedupeKey);
  const record = filedRecord(inbound, { reference });
  ledger.mark(dedupeKey, record);
  await rt.log("info", "receipt_filed", { reference, accountId: record.accountId, hasText: record.hasText });

  return rt.result({ ok: true, code: "filed", routeKind: "filed", ...record });
}

if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
