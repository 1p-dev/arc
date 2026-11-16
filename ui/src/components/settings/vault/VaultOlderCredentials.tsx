import { AlertTriangle, Download, RefreshCw } from "lucide-react";

import { SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { VaultMigrationStatus } from "@/gateway/vaultApi";
import { cn } from "@/lib/utils";
import { VAULT_BUTTON_CLASS } from "./vault-ui";

function migrationSummary(migration: VaultMigrationStatus | null) {
  const totals = { ready: 0, review: 0, conflicts: 0, imported: 0, failed: 0 };
  if (!migration) return totals;
  for (const section of Object.values(migration)) {
    if (!section || typeof section !== "object") continue;
    const summary = (section as { summary?: unknown }).summary;
    if (!summary || typeof summary !== "object") continue;
    for (const [key, raw] of Object.entries(summary)) {
      if (typeof raw !== "number") continue;
      const normalized = key.toLowerCase();
      if (normalized === "ready") totals.ready += raw;
      else if (normalized.includes("review")) totals.review += raw;
      else if (normalized.includes("conflict")) totals.conflicts += raw;
      else if (normalized.includes("import") || normalized === "removed") totals.imported += raw;
      else if (normalized.includes("fail")) totals.failed += raw;
    }
  }
  return totals;
}

/**
 * Credentials from before the vault (environment variables, settings files)
 * that could be imported. Gone once the installation is vault-native.
 */
export function VaultOlderCredentials({
  migration,
  busy,
  onRefresh,
  onImport,
}: {
  migration: VaultMigrationStatus | null;
  busy: boolean;
  onRefresh: () => Promise<void>;
  onImport: () => Promise<void>;
}) {
  const summary = migrationSummary(migration);
  const profile = migration?.installation?.profile;
  const needsAttention = summary.ready + summary.review + summary.conflicts + summary.failed;

  if (profile === "vault-native") {
    return null;
  }

  return (
    <section aria-labelledby="vault-older-heading" className="space-y-4">
      <SectionHeader
        headingId="vault-older-heading"
        testId="vault-older-header"
        title="Older credentials"
        count={needsAttention > 0 ? <SectionCount value={needsAttention} label="to review" /> : "Nothing waiting to import"}
        description="Keys and passwords found in environment variables and settings files from before the vault. Import copies them in; the originals stay where they are."
        actions={(
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={VAULT_BUTTON_CLASS}
              onClick={() => void onRefresh()}
              disabled={busy}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} aria-hidden="true" /> Check again
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={VAULT_BUTTON_CLASS}
              onClick={() => void onImport()}
              disabled={busy || summary.ready === 0}
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" /> Import
            </Button>
          </>
        )}
      />
      {needsAttention > 0 && (
        <dl className="grid grid-cols-2 gap-4 rounded-xl bg-card px-4 py-4 shadow-surface sm:grid-cols-5 sm:px-5">
          {[
            ["Ready", summary.ready],
            ["To review", summary.review],
            ["Duplicates", summary.conflicts],
            ["Imported", summary.imported],
            ["Failed", summary.failed],
          ].map(([label, value]) => (
            <div key={label} className="space-y-1">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="text-2xl font-semibold tabular-nums text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {(summary.review > 0 || summary.conflicts > 0) && (
        <Notice tone="warning" accent>
          <AlertTriangle aria-hidden="true" />
          <NoticeText>
            Similar credentials are kept apart. Check where each one comes from and test it before importing. Don't overwrite one, and don't put it back in an environment variable.
          </NoticeText>
        </Notice>
      )}
    </section>
  );
}
