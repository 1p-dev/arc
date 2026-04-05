import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useBackupApi, type AuditEntry } from "@/gateway/backupApi";

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString();
}

export default function AuditPanel() {
  const api = useBackupApi();
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await api.listAudit(200, 0);
      setEntries(rows);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return (
    <Card className="p-4">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-lg font-medium">Audit Log</h2>
        <Button variant="ghost" size="sm" onClick={refresh} disabled={loading}>
          <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>
      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">No audit entries.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground border-b border-border">
                <th className="font-medium py-2 pr-3">When</th>
                <th className="font-medium py-2 pr-3">Actor</th>
                <th className="font-medium py-2 pr-3">Action</th>
                <th className="font-medium py-2 pr-3">Target</th>
                <th className="font-medium py-2">Details</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id} className="border-b border-border/50">
                  <td className="py-2 pr-3 text-xs text-muted-foreground whitespace-nowrap">
                    {formatDate(e.at)}
                  </td>
                  <td className="py-2 pr-3 text-xs">{e.actor}</td>
                  <td className="py-2 pr-3 text-xs font-mono">{e.action}</td>
                  <td className="py-2 pr-3 text-xs font-mono truncate max-w-[10rem]">
                    {e.targetId}
                  </td>
                  <td className="py-2 text-xs text-muted-foreground">
                    {e.details ? JSON.stringify(e.details) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
