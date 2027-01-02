import { useState } from "react";
import { History } from "lucide-react";
import { Link } from "react-router-dom";

import EmptyState from "@/components/EmptyState";
import { SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { VaultAuditRecord, VaultPrincipalType } from "@/gateway/vaultApi";
import { useMinuteNow } from "@/hooks/useMinuteNow";
import { formatExactInstant } from "@/lib/duration";
import { VAULT_RECORD_LIST_CLASS, VaultRecordRow, type VaultRecordDetail } from "./VaultRecordRow";
import {
  shortVaultId,
  vaultIntegrationName,
  vaultItemName,
  vaultParty,
  type VaultNames,
  type VaultPrincipalDirectory,
} from "./vault-names";
import { VAULT_BUTTON_CLASS, VAULT_LINK_CLASS, type VaultTone } from "./vault-ui";

const OUTCOMES: Record<VaultAuditRecord["outcome"], { label: string; tone: VaultTone }> = {
  allowed: { label: "Allowed", tone: "success" },
  denied: { label: "Denied", tone: "warning" },
  error: { label: "Error", tone: "danger" },
};

/** The audit's commonest actions in the operator's words; any other reads as its code in words. */
const ACTION_WORDS: Record<string, string> = {
  create: "Created",
  replace: "Value replaced",
  integration_replace: "Value replaced",
  metadata_update: "Details changed",
  delete: "Deleted",
  grant: "Access granted",
  revoke: "Access removed",
  access_mode: "Sharing control changed",
  resolve: "Used",
  use: "Used",
  get_use: "Used",
  integration_use: "Used",
  get_read: "Value read",
  use_request: "Use requested",
  access_request: "Access requested",
  access_request_approve: "Request approved",
  access_request_deny: "Request denied",
  access_request_cancel: "Request cancelled",
  binding_create: "Connected",
  binding_revoke: "Disconnected",
  session_open: "Session started",
  session_release: "Session ended",
  session_revoke: "Session ended",
  harness_key_file: "Given to a harness agent as a file",
  harness_key_file_start: "Harness agent started with it",
  backup_export: "Backed up",
  backup_import: "Restored from a backup",
  backup_code_reveal: "Backup code reveal",
};

/** A code in words: "no_grant" reads "No grant". */
function codeWords(code: string): string {
  const words = code.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

function actionWords(action: string): string {
  return ACTION_WORDS[action] ?? (codeWords(action) || "Recorded");
}

const PRINCIPAL_TYPES = new Set<string>(["operator", "main-agent", "agent", "project", "trusted-agents", "integration", "harness"]);

/** A row of the redacted use audit: what was done to which item, by whom and through what, when, and how it went. */
function VaultAuditRow({
  record,
  directory,
  names,
  now,
}: {
  record: VaultAuditRecord;
  directory: VaultPrincipalDirectory;
  names: VaultNames;
  now: number;
}) {
  const party = PRINCIPAL_TYPES.has(record.principalType)
    ? vaultParty(
        { principalType: record.principalType as VaultPrincipalType, principalId: record.principalId || undefined },
        directory,
        names,
      )
    : { name: shortVaultId(`${record.principalType}:${record.principalId}`), exactId: `${record.principalType}:${record.principalId}` };
  // An integration's consumer is its own id, which the name already says.
  const consumer = record.consumer && record.consumer !== record.principalId ? vaultIntegrationName(record.consumer, names) : undefined;
  const outcome = OUTCOMES[record.outcome] ?? { label: record.outcome, tone: "neutral" as const };
  const itemPath = record.itemId ? `/admin/vault/${encodeURIComponent(record.itemId)}` : undefined;

  const details: VaultRecordDetail[] = [];
  if (record.itemId) {
    details.push({ label: "Item", text: names.items.get(record.itemId), code: `vault:${record.itemId}`, copy: "item ID" });
  }
  details.push({ label: "By", text: party.name, code: party.exactId, copy: "actor ID" });
  if (consumer) details.push({ label: "Through", code: record.consumer, copy: "consumer" });
  details.push({ label: "Action", code: record.action });
  if (record.detailCode) details.push({ label: "Reason", code: record.detailCode });
  details.push({ label: "When", text: formatExactInstant(record.timestamp) });
  details.push({ label: "Record", code: record.id, copy: "record ID" });
  if (itemPath) details.push({ label: "Open", link: { to: itemPath, label: "Open item" } });

  return (
    <VaultRecordRow
      layout="event"
      lead={{
        title: actionWords(record.action),
        sub: record.itemId && itemPath ? (
          <Link to={itemPath} className={VAULT_LINK_CLASS}>
            {vaultItemName(record.itemId, names)}
          </Link>
        ) : (
          "No item"
        ),
      }}
      target={{ title: party.name, sub: consumer ? `via ${consumer}` : undefined }}
      // The reason a refusal gives, where a sharing change shows its rights.
      rights={record.detailCode ? codeWords(record.detailCode) : undefined}
      at={record.timestamp}
      now={now}
      status={outcome}
      details={details}
    />
  );
}

/** The redacted use audit: who used or changed an item, newest first. Values are never in it. */
export function VaultAuditSection({
  records,
  directory,
  names,
}: {
  records: VaultAuditRecord[];
  directory: VaultPrincipalDirectory;
  names: VaultNames;
}) {
  const [expanded, setExpanded] = useState(false);
  const now = useMinuteNow();
  const visible = expanded ? records : records.slice(0, 8);
  return (
    <section aria-labelledby="vault-audit-heading" className="space-y-4">
      <SectionHeader
        headingId="vault-audit-heading"
        testId="vault-audit-header"
        title="Audit log"
        count={records.length > 0 ? <SectionCount value={records.length} label={records.length === 1 ? "entry" : "entries"} /> : undefined}
        description="Every use or change of an item, newest first. A read that worked is kept for 72 hours; changes and refusals stay. Values are never recorded."
        actions={records.length > 8 ? (
          <Button type="button" size="sm" variant="ghost" className={VAULT_BUTTON_CLASS} onClick={() => setExpanded((value) => !value)}>
            {expanded ? "Show less" : `Show all ${records.length}`}
          </Button>
        ) : undefined}
      />
      {visible.length === 0 ? (
        <EmptyState icon={History} title="Nothing recorded yet" description="Uses and changes show here as they happen." />
      ) : (
        <ul className={VAULT_RECORD_LIST_CLASS}>
          {visible.map((record) => (
            <VaultAuditRow key={record.id} record={record} directory={directory} names={names} now={now} />
          ))}
        </ul>
      )}
    </section>
  );
}
