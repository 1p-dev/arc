import { Link } from "react-router-dom";

import type { VaultAccessEvent } from "@/gateway/vaultApi";
import { formatExactInstant } from "@/lib/duration";
import { VaultRecordRow, type VaultRecordDetail } from "./VaultRecordRow";
import { vaultItemName, vaultParty, type VaultNames, type VaultPrincipalDirectory } from "./vault-names";
import { vaultActionList, vaultRightsPhrase } from "./vault-rights";
import { VAULT_LINK_CLASS, type VaultTone } from "./vault-ui";

function eventLabel(event: VaultAccessEvent): string {
  switch (event.type) {
    case "grant-created":
      return event.effect === "deny" ? "Access blocked" : "Access granted";
    case "grant-revoked":
      return "Access revoked";
    case "request-created":
      return "Access requested";
    case "request-approved":
      return "Request approved";
    case "request-denied":
      return "Request denied";
    case "access-mode-changed":
      return "Sharing control changed";
  }
}

const STATUS_TONES: Record<string, VaultTone> = {
  Active: "success",
  Approved: "success",
  Pending: "warning",
  Denied: "neutral",
  Revoked: "neutral",
};

/** Where a record stands now, read from the rest of the history: a grant revoked later reads Revoked. */
function sharingChangeStatus(event: VaultAccessEvent, events: readonly VaultAccessEvent[]): string | undefined {
  const revoked = event.grantId
    ? events.some((candidate) => candidate.type === "grant-revoked" && candidate.grantId === event.grantId)
    : false;
  if (event.type === "grant-revoked" || revoked) return "Revoked";
  if (event.type === "grant-created" || event.type === "request-approved") return "Active";
  if (event.type === "request-denied") return "Denied";
  if (event.type !== "request-created") return undefined;
  const outcome = events.find(
    (candidate) =>
      candidate.requestId === event.requestId &&
      (candidate.type === "request-approved" || candidate.type === "request-denied"),
  );
  return outcome?.type === "request-approved" ? "Approved" : outcome?.type === "request-denied" ? "Denied" : "Pending";
}

/** The request a grant came from, whose maker is who asked for it. */
function requestOrigin(event: VaultAccessEvent, events: readonly VaultAccessEvent[]): VaultAccessEvent | undefined {
  const approval = event.grantId
    ? events.find((candidate) => candidate.type === "request-approved" && candidate.grantId === event.grantId)
    : undefined;
  const requestId = approval?.requestId ?? (event.type === "request-approved" ? event.requestId : undefined);
  if (!requestId) return undefined;
  return events.find((candidate) => candidate.type === "request-created" && candidate.requestId === requestId);
}

function itemPath(event: VaultAccessEvent): string {
  return `/admin/vault/${encodeURIComponent(event.itemId)}${event.grantId ? `?grant=${encodeURIComponent(event.grantId)}` : ""}`;
}

/**
 * One sharing change: what happened and to which item, who it was for and
 * where, the rights, when and by whom, and where it stands now. Ids, the exact
 * time, the reason and who asked wait in its Details.
 */
export function VaultSharingChangeRow({
  event,
  events,
  directory,
  names,
  now,
  showItem,
}: {
  event: VaultAccessEvent;
  events: readonly VaultAccessEvent[];
  directory: VaultPrincipalDirectory;
  names: VaultNames;
  now: number;
  /** The whole vault's list names each row's item; an item's own page does not repeat it. */
  showItem: boolean;
}) {
  const actor = vaultParty(event.actor, directory, names);
  const target = event.target ? vaultParty(event.target, directory, names) : undefined;
  const status = sharingChangeStatus(event, events);
  const origin = requestOrigin(event, events);
  const requester = origin && origin.id !== event.id ? vaultParty(origin.actor, directory, names) : undefined;
  const itemName = vaultItemName(event.itemId, names);

  const details: VaultRecordDetail[] = [
    { label: "Item", text: names.items.get(event.itemId), code: `vault:${event.itemId}`, copy: "item ID" },
  ];
  if (target) {
    details.push({ label: "For", text: target.name, code: target.exactId, copy: "recipient ID" });
    details.push(
      target.project
        ? { label: "Scope", text: target.project.name, code: target.project.id, copy: "scope project ID" }
        : { label: "Scope", text: "All projects" },
    );
    if (target.unmatched) details.push({ label: "Note", text: target.unmatched });
  }
  if (event.actions?.length) details.push({ label: "Rights", text: vaultActionList(event.actions) });
  details.push({ label: "Changed by", text: actor.name, code: actor.exactId, copy: "actor ID" });
  if (actor.project) {
    details.push({ label: "Their project", text: actor.project.name, code: actor.project.id, copy: "actor project ID" });
  }
  if (requester) details.push({ label: "Requested by", text: requester.name, code: requester.exactId, copy: "requester ID" });
  if (event.detail) details.push({ label: "Reason", text: event.detail });
  details.push({ label: "When", text: formatExactInstant(event.timestamp) });
  if (event.grantId) details.push({ label: "Grant", code: event.grantId, copy: "grant ID" });
  if (event.requestId) details.push({ label: "Request", code: event.requestId, copy: "request ID" });
  details.push({ label: "Record", code: event.id, copy: "record ID" });
  details.push({
    label: "Open",
    link: event.grantId
      ? { to: itemPath(event), label: "Review access" }
      : { to: itemPath(event), label: showItem ? "Open item" : "Item overview" },
  });

  return (
    <VaultRecordRow
      layout="event"
      lead={{
        title: eventLabel(event),
        sub: showItem ? (
          <Link to={itemPath(event)} className={VAULT_LINK_CLASS}>
            {itemName}
          </Link>
        ) : undefined,
      }}
      target={target ? { title: target.name, sub: target.scope } : undefined}
      rights={event.actions?.length ? vaultRightsPhrase(event.actions, event.effect) : undefined}
      at={event.timestamp}
      by={actor.name}
      now={now}
      status={status ? { label: status, tone: STATUS_TONES[status] ?? "neutral" } : undefined}
      details={details}
    />
  );
}
