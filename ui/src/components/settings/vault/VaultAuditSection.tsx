import { useState } from "react";
import { History } from "lucide-react";
import { Link } from "react-router-dom";

import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { VaultAuditRecord } from "@/gateway/vaultApi";
import { cn } from "@/lib/utils";
import {
  VAULT_BUTTON_CLASS,
  VAULT_LINK_CLASS,
  VAULT_ROW_CLASS,
  VaultBadge,
  formatVaultDate,
  type VaultTone,
} from "./vault-ui";

const OUTCOMES: Record<VaultAuditRecord["outcome"], { label: string; tone: VaultTone }> = {
  allowed: { label: "Allowed", tone: "success" },
  denied: { label: "Denied", tone: "warning" },
  error: { label: "Error", tone: "danger" },
};

/** The redacted use audit: who used or changed an item, newest first. Values are never in it. */
export function VaultAuditSection({ records }: { records: VaultAuditRecord[] }) {
  const [expanded, setExpanded] = useState(false);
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
        <div className={SECTION_LIST_CLASS}>
          {visible.map((record) => {
            const outcome = OUTCOMES[record.outcome] ?? { label: record.outcome, tone: "neutral" as const };
            return (
              <div
                key={record.id}
                className={cn("grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[11rem_minmax(0,1fr)_auto] sm:items-start", VAULT_ROW_CLASS)}
              >
                <span className="tabular-nums text-muted-foreground">{formatVaultDate(record.timestamp)}</span>
                <div className="min-w-0 space-y-0.5 break-words text-muted-foreground">
                  <p>
                    <span className="text-sm font-medium text-foreground">{record.action}</span>
                    <span> by </span>
                    <code className="break-all font-mono" translate="no">
                      {record.principalType}:{record.principalId}
                    </code>
                    <span> via {record.consumer}</span>
                    {record.detailCode ? <span> · {record.detailCode}</span> : null}
                  </p>
                  {record.itemId ? (
                    <p className="flex flex-wrap items-center gap-x-2">
                      <Link to={`/admin/vault/${encodeURIComponent(record.itemId)}`} className={VAULT_LINK_CLASS}>
                        Open item
                      </Link>
                      <code className="break-all font-mono" translate="no">vault:{record.itemId}</code>
                    </p>
                  ) : null}
                </div>
                <VaultBadge tone={outcome.tone} className="justify-self-start sm:justify-self-end">{outcome.label}</VaultBadge>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
