import { useEffect, useMemo, useState } from "react";
import { Copy, Eye, EyeOff, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createBackupApi, describeBackupError } from "@/gateway/backupApi";
import { useGateway } from "@/gateway/hooks";

export interface BackupCodeRevealProps {
  itemId: string;
  label: string;
  expired?: boolean;
  compact?: boolean;
}

/**
 * Operator-browser-only reveal and copy control for a minted backup code
 * (`backup.export.revealCode`). Keeps the value strictly in local component
 * state — never in query caches, URLs, or logs — and clears it on hide,
 * unmount, or item change.
 */
export function BackupCodeReveal({ itemId, label, expired = false, compact = false }: BackupCodeRevealProps) {
  const gateway = useGateway();
  const backupApi = useMemo(() => createBackupApi(gateway), [gateway]);
  const [revealedValue, setRevealedValue] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRevealedValue(null);
    setError(null);
    setLoading(false);
    return () => {
      setRevealedValue(null);
    };
  }, [itemId]);

  if (expired) {
    return (
      <p className="text-xs text-muted-foreground" data-backup-code-expired>
        This backup code has expired and can no longer be shown.
      </p>
    );
  }

  const reveal = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await backupApi.revealBackupCode(itemId);
      setRevealedValue(res.value);
    } catch (err) {
      setRevealedValue(null);
      setError(describeBackupError(err));
    } finally {
      setLoading(false);
    }
  };

  const copy = async () => {
    if (!revealedValue) return;
    try {
      await navigator.clipboard.writeText(revealedValue);
      toast.success("Backup code copied");
    } catch {
      toast.error("Could not copy backup code to the clipboard.");
    }
  };

  if (revealedValue !== null) {
    return (
      <div className={compact ? "flex flex-wrap items-center gap-2" : "space-y-2"} data-backup-code-revealed>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Input
            readOnly
            autoComplete="off"
            spellCheck={false}
            value={revealedValue}
            aria-label={label}
            className="h-8 font-mono text-xs"
          />
          <Button type="button" size="sm" variant="outline" onClick={() => void copy()}>
            <Copy className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Copy
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setRevealedValue(null)}>
            <EyeOff className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Hide
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={compact ? "space-y-1" : "space-y-2"}>
      <div className="flex flex-wrap items-center gap-2">
        {compact ? <span className="text-xs text-muted-foreground">{label}</span> : null}
        <Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void reveal()}>
          {loading ? (
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Eye className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          )}
          Show backup code
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
