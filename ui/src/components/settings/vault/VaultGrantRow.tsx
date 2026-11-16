import type { ReactNode } from "react";

import type { VaultGrant } from "@/gateway/vaultApi";
import { formatExactInstant, formatRelativeInstant } from "@/lib/duration";
import { VaultRecordRow, type VaultRecordDetail } from "./VaultRecordRow";
import { vaultParty, type VaultNames, type VaultPrincipalDirectory } from "./vault-names";
import { vaultActionList, vaultGrantExpired, vaultRightsPhrase } from "./vault-rights";

/**
 * One grant on an item's Current access: who holds it and where, its rights,
 * who granted it and when, where it stands, and its Remove control in view.
 * The recipient's, the grant's and the granter's ids and the full times wait
 * in its Details.
 */
export function VaultGrantRow({
  grant,
  directory,
  names,
  now,
  highlighted,
  action,
}: {
  grant: VaultGrant;
  directory: VaultPrincipalDirectory;
  names: VaultNames;
  now: number;
  highlighted: boolean;
  /** Remove access or Remove block; absent once the grant has expired. */
  action?: ReactNode;
}) {
  const recipient = vaultParty(
    { principalType: grant.principalType, principalId: grant.principalId, projectId: grant.projectId },
    directory,
    names,
  );
  const creator = vaultParty(grant.createdBy, directory, names);
  const expired = vaultGrantExpired(grant, now);
  const status = expired
    ? { label: "Expired", tone: "neutral" as const }
    : grant.effect === "deny"
      ? { label: "Blocked", tone: "danger" as const }
      : { label: "Active", tone: "success" as const };

  const details: VaultRecordDetail[] = [
    { label: "For", text: recipient.name, code: recipient.exactId, copy: "recipient ID" },
    grant.projectId
      ? { label: "Scope", text: recipient.project?.name, code: grant.projectId, copy: "scope project ID" }
      : { label: "Scope", text: "All projects" },
  ];
  if (recipient.unmatched) details.push({ label: "Note", text: recipient.unmatched });
  details.push({ label: grant.effect === "deny" ? "Blocked rights" : "Rights", text: vaultActionList(grant.actions) });
  details.push({ label: "Granted by", text: creator.name, code: creator.exactId, copy: "granter ID" });
  if (creator.project) {
    details.push({ label: "Their project", text: creator.project.name, code: creator.project.id, copy: "granter project ID" });
  }
  details.push({ label: "Granted", text: formatExactInstant(grant.createdAt) });
  details.push({ label: expired ? "Expired" : "Expires", text: grant.expiresAt ? formatExactInstant(grant.expiresAt) : "Never" });
  details.push({ label: "Grant", code: grant.id, copy: "grant ID" });

  return (
    <VaultRecordRow
      layout="grant"
      id={`vault-grant-${grant.id}`}
      highlighted={highlighted}
      defaultOpen={highlighted}
      lead={{
        title: recipient.name,
        sub:
          grant.expiresAt && !expired
            ? `${recipient.scope ?? "All projects"} · expires ${formatRelativeInstant(grant.expiresAt, now, { midSentence: true })}`
            : recipient.scope,
      }}
      rights={vaultRightsPhrase(grant.actions, grant.effect)}
      at={grant.createdAt}
      by={creator.name}
      now={now}
      status={status}
      actions={action}
      details={details}
    />
  );
}
