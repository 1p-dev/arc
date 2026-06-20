import { useCallback, useEffect, useRef, useState } from "react";
import { Upload, CheckCircle2, AlertCircle, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { useGateway } from "@/gateway/hooks";
import {
  useBackupApi,
  type CollisionResolution,
  type EntityDiff,
  type ImportDiff,
  type ImportRecord,
} from "@/gateway/backupApi";
import { toast } from "sonner";

interface UploadSlot {
  file: File;
  progress: number;
  done: boolean;
  error?: string;
}

export default function ImportsPanel() {
  const api = useBackupApi();
  const gateway = useGateway();
  const [importId, setImportId] = useState<string | null>(null);
  const [status, setStatus] = useState<ImportRecord | null>(null);
  const [slots, setSlots] = useState<UploadSlot[]>([]);
  const [diff, setDiff] = useState<ImportDiff | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, CollisionResolution>>({});
  const [applying, setApplying] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const reset = () => {
    setImportId(null);
    setStatus(null);
    setSlots([]);
    setDiff(null);
    setResolutions({});
  };

  const pollStatus = useCallback(async () => {
    if (!importId) return;
    const s = await api.getImportStatus(importId);
    if (s) setStatus(s);
  }, [api, importId]);

  useEffect(() => {
    if (!importId || status?.status === "applied" || status?.status === "failed") return;
    const t = setInterval(pollStatus, 2000);
    return () => clearInterval(t);
  }, [importId, status?.status, pollStatus]);

  const onFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const arr = Array.from(files).filter((f) => f.name.endsWith(".zip"));
    if (arr.length === 0) {
      toast.error("Select one or more .zip parts");
      return;
    }

    // Create import session if not yet created
    let id = importId;
    if (!id) {
      try {
        const created = await api.createImport();
        id = created.importId;
        setImportId(id);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
        return;
      }
    }

    const nextSlots: UploadSlot[] = arr.map((f) => ({ file: f, progress: 0, done: false }));
    setSlots((prev) => [...prev, ...nextSlots]);

    for (let i = 0; i < nextSlots.length; i++) {
      const slot = nextSlots[i];
      try {
        await uploadBackupPart(gateway, id!, slot.file, (p) => {
          setSlots((prev) => {
            const next = [...prev];
            const idx = next.findIndex((s) => s.file === slot.file);
            if (idx >= 0) next[idx] = { ...next[idx], progress: p };
            return next;
          });
        });
        setSlots((prev) => {
          const next = [...prev];
          const idx = next.findIndex((s) => s.file === slot.file);
          if (idx >= 0) next[idx] = { ...next[idx], progress: 1, done: true };
          return next;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSlots((prev) => {
          const next = [...prev];
          const idx = next.findIndex((s) => s.file === slot.file);
          if (idx >= 0) next[idx] = { ...next[idx], error: msg };
          return next;
        });
        toast.error(`Upload failed: ${msg}`);
      }
    }
    await pollStatus();
  };

  const runPreview = async () => {
    if (!importId) return;
    try {
      const d = await api.previewImport(importId);
      setDiff(d);
      // Merge, never destroy: default every COLLISION to "skip" so an import
      // leaves existing items untouched. New items are created regardless;
      // overwriting an existing item is an explicit per-item opt-in.
      const res: Record<string, CollisionResolution> = {};
      for (const e of d.entities) {
        res[`${e.type}:${e.id}`] = "skip";
      }
      setResolutions(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const runApply = async () => {
    if (!importId || !diff) return;
    // What the apply will actually write: every NEW item is created; an EXISTING
    // (collision) item is written only if you chose "overwrite". Missing-dep
    // items are skipped. This mirrors the merge-by-default behaviour.
    const created = diff.entities.filter((e) => e.action === "new").length;
    const overwritten = diff.entities.filter(
      (e) => e.action === "collision" && resolutions[`${e.type}:${e.id}`] === "overwrite",
    ).length;
    const skipped = diff.entities.length - created - overwritten;
    if (
      !window.confirm(
        `Apply import?\n\n• ${created} new item(s) created\n• ${overwritten} existing item(s) overwritten\n• ${skipped} left untouched\n\nNothing else is changed or deleted.`,
      )
    )
      return;
    setApplying(true);
    try {
      const result = await api.applyImport(importId, {
        perEntity: resolutions,
        missingDeps: "skip",
      });
      toast.success(`Applied ${result.applied}, skipped ${result.skipped}`);
      await pollStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card className="rounded-lg border-border shadow-sm p-6">
        <h2 className="text-lg font-semibold mb-1">Upload Backup</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Select all zip parts from a previous export. Drag them in or pick them together.
        </p>
        <div
          className="rounded-lg border-2 border-dashed border-border bg-card/40 p-10 text-center hover:border-primary hover:bg-sidebar-accent/40 transition-colors cursor-pointer"
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            onFiles(e.dataTransfer.files);
          }}
        >
          <div className="w-12 h-12 rounded-lg bg-sidebar-accent flex items-center justify-center mx-auto mb-3">
            <Upload className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
          </div>
          <div className="text-sm">
            <span className="text-primary font-semibold">Choose files</span>
            <span className="text-muted-foreground"> or drag and drop</span>
          </div>
          <div className="text-xs text-muted-foreground mt-1">.zip parts only</div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip"
            multiple
            className="hidden"
            onChange={(e) => onFiles(e.target.files)}
          />
        </div>
        {slots.length > 0 && (
          <div className="mt-4 space-y-2">
            {slots.map((s, i) => (
              <div key={`${s.file.name}-${i}`} className="flex items-center gap-3 text-sm">
                {s.error ? (
                  <XCircle className="w-4 h-4 text-destructive shrink-0" />
                ) : s.done ? (
                  <CheckCircle2 className="w-4 h-4 text-[hsl(var(--status-done))] shrink-0" />
                ) : (
                  <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin shrink-0" />
                )}
                <span className="flex-1 truncate font-mono">{s.file.name}</span>
                <span className="text-xs text-muted-foreground w-12 text-right">
                  {Math.round(s.progress * 100)}%
                </span>
              </div>
            ))}
          </div>
        )}
        {status && (
          <div className="mt-3 text-sm text-muted-foreground">
            Status: <span className="font-medium text-foreground">{status.status}</span>
            {status.partCount != null && (
              <> · {status.partsReceived}/{status.partCount} parts</>
            )}
          </div>
        )}
        {status?.status === "staged" && !diff && (
          <div className="mt-3">
            <Button onClick={runPreview}>Preview Diff</Button>
          </div>
        )}
        {(importId || slots.length > 0) && (
          <div className="mt-3">
            <Button variant="ghost" size="sm" onClick={reset}>
              Reset
            </Button>
          </div>
        )}
      </Card>

      {diff && (
        <Card className="rounded-lg border-border shadow-sm p-6">
          <h2 className="text-lg font-semibold mb-1">Preview</h2>
          <p className="text-sm text-muted-foreground mb-3">
            Export {diff.exportId} · {diff.partCount} parts · {diff.entities.length} entities ·{" "}
            {diff.schemaVersionOk ? (
              <span className="text-[hsl(var(--status-done))]">schema ok</span>
            ) : (
              <span className="text-destructive">schema mismatch</span>
            )}
          </p>
          <DiffTable
            entities={diff.entities}
            resolutions={resolutions}
            setResolutions={setResolutions}
          />
          <Separator className="my-4" />
          <div className="flex items-center gap-2">
            <Button onClick={runApply} disabled={applying || !diff.schemaVersionOk}>
              {applying ? "Applying…" : "Apply Import"}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}

function DiffTable({
  entities,
  resolutions,
  setResolutions,
}: {
  entities: EntityDiff[];
  resolutions: Record<string, CollisionResolution>;
  setResolutions: (r: Record<string, CollisionResolution>) => void;
}) {
  const setRes = (key: string, value: CollisionResolution) => {
    setResolutions({ ...resolutions, [key]: value });
  };
  return (
    <div className="space-y-1 max-h-96 overflow-y-auto">
      {entities.map((e) => {
        const key = `${e.type}:${e.id}`;
        const actionColor =
          e.action === "new"
            ? "text-[hsl(var(--status-done))]"
            : e.action === "collision"
            ? "text-[hsl(var(--status-warn))]"
            : "text-destructive";
        return (
          <div key={key} className="flex items-center gap-3 text-sm py-1 border-b border-border/50">
            <span className="text-xs uppercase text-muted-foreground w-20">{e.type}</span>
            <span className="flex-1 truncate">{e.name}</span>
            <span className={`text-xs ${actionColor} w-24`}>
              {e.action === "missing_dep" ? (
                <span title={e.missing?.join(", ")}>
                  <AlertCircle className="w-3 h-3 inline mr-1" />
                  missing dep
                </span>
              ) : (
                e.action
              )}
            </span>
            {e.action === "collision" ? (
              <select
                value={resolutions[key] ?? "skip"}
                onChange={(ev) => setRes(key, ev.target.value as CollisionResolution)}
                className="text-xs border border-border rounded px-1.5 py-1 bg-background"
              >
                <option value="skip">keep existing</option>
                <option value="overwrite">overwrite</option>
              </select>
            ) : (
              <span className="text-xs text-muted-foreground w-28 text-right">
                {e.action === "new" ? "will create" : "skipped"}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Backup-part upload (chunked, reuses workspace-upload endpoints with a
// backup-import target).
// ---------------------------------------------------------------------------

interface GatewayClientLike {
  httpBaseUrl: string | null | undefined;
  token: string | null | undefined;
}

async function uploadBackupPart(
  gateway: GatewayClientLike,
  importId: string,
  file: File,
  onProgress: (fraction: number) => void,
): Promise<void> {
  const token = gateway.token;
  if (!token) throw new Error("Gateway not connected");

  // Relative same-origin paths: dev Vite proxies /__jobs__ to the instance and
  // the deployed UI shares the gateway origin, so neither needs CORS. An
  // absolute httpBaseUrl URL (localhost:3248 -> host.example.com) is cross-origin and
  // would be blocked, exactly like the serve-file download was.
  const startRes = await fetch("/__jobs__/workspace-upload/start", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      totalBytes: file.size,
      target: { type: "backup-import", importId, filename: file.name },
    }),
  });
  if (!startRes.ok) {
    const text = await startRes.text();
    throw new Error(`start failed: ${text}`);
  }
  const { uploadId } = (await startRes.json()) as { uploadId: string };

  const chunkSize = 8 * 1024 * 1024;
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(offset + chunkSize, file.size);
    const chunk = file.slice(offset, end);
    const chunkUrl = `/__jobs__/workspace-upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`;
    const res = await fetch(chunkUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
      },
      body: chunk,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`chunk failed: ${text}`);
    }
    const { receivedBytes } = (await res.json()) as { receivedBytes: number };
    offset = receivedBytes;
    onProgress(offset / file.size);
  }

  const completeRes = await fetch("/__jobs__/workspace-upload/complete", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ uploadId }),
  });
  if (!completeRes.ok) {
    const text = await completeRes.text();
    throw new Error(`complete failed: ${text}`);
  }
}
