import { useCallback, useEffect, useState } from "react";
import { ClipboardList, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import CodeViewer from "@/components/workspace/CodeViewer";
import { useBackupApi, type AuditEntry } from "@/gateway/backupApi";

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString();
}

export default function AuditPanel() {
  const api = useBackupApi();
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<AuditEntry | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setEntries(await api.listAudit(200, 0));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return (
    <Card className="rounded-lg border-border shadow-sm p-6">
      <div className="flex items-center justify-between mb-1">
        <h2 className="text-lg font-semibold">Audit Log</h2>
        <Button variant="ghost" size="sm" onClick={refresh} disabled={loading} className="rounded-full">
          <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        Every backup export, import, and delete action is recorded here.
      </p>
      {entries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/40 px-6 py-12 flex flex-col items-center justify-center text-center">
          <div className="w-12 h-12 rounded-lg bg-sidebar-accent flex items-center justify-center mb-3">
            <ClipboardList className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
          </div>
          <p className="text-sm font-medium text-foreground">No audit entries</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm">
            Once you create or restore a backup the action will show up here.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground bg-muted/40">
                <th className="font-medium px-3 py-2.5">When</th>
                <th className="font-medium px-3 py-2.5">Actor</th>
                <th className="font-medium px-3 py-2.5">Action</th>
                <th className="font-medium px-3 py-2.5">Target</th>
                <th className="font-medium px-3 py-2.5">Details</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e, i) => (
                <tr key={e.id} className={`border-t border-border/50 ${i % 2 === 1 ? "bg-muted/20" : ""}`}>
                  <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">{formatDate(e.at)}</td>
                  <td className="px-3 py-2 text-xs">{e.actor}</td>
                  <td className="px-3 py-2 text-xs font-mono">{e.action}</td>
                  <td className="px-3 py-2 text-xs font-mono truncate max-w-[10rem]">{e.targetId}</td>
                  <td className="px-3 py-2 text-xs">
                    {e.details && Object.keys(e.details).length > 0 ? (
                      <button
                        type="button"
                        className="text-primary hover:underline cursor-pointer"
                        onClick={() => setDetail(e)}
                      >
                        Details
                      </button>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={!!detail} onOpenChange={(open) => { if (!open) setDetail(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="font-mono text-sm break-all">
              {detail?.action} · {detail?.targetId}
            </DialogTitle>
          </DialogHeader>
          <div className="text-xs text-muted-foreground -mt-2">{detail ? formatDate(detail.at) : ""}</div>
          <div className="h-[55vh] rounded-lg border border-border bg-muted/20 p-2 overflow-hidden">
            {detail?.details && (
              <CodeViewer content={JSON.stringify(detail.details, null, 2)} mimeType="application/json" />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
