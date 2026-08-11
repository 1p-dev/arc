import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { clearSafeMode } from "@/gateway/safeModeApi";
import { useSystemResources } from "@/monitors/hooks";
import { systemResourcesMonitor } from "@/monitors/instances";

/**
 * Global banner shown while the gateway is in OOM safe mode. Unlike the
 * pressure banner this deliberately ignores snapshot staleness: safe mode is
 * boot state served by the status RPC, not a sampler reading, and a breaker
 * lock persists on disk until an operator releases it -- a tenant sat blocked
 * for eleven days with the reason invisible, which is why this banner and its
 * clear button exist. The clear RPC is admin-scoped; a session without the
 * scope sees the error inline instead of a silent failure.
 */
export function SafeModeBanner() {
  const gateway = useGateway();
  const { data } = useSystemResources();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const safeMode = data?.safeMode;
  if (!safeMode?.active) return null;

  const locked = safeMode.locked;
  const since = safeMode.sinceMs ? new Date(safeMode.sinceMs).toLocaleString() : null;
  const expires = safeMode.expiresAtMs ? new Date(safeMode.expiresAtMs).toLocaleTimeString() : null;

  const onClear = async () => {
    if (!gateway || busy) return;
    setBusy(true);
    setError(null);
    try {
      await clearSafeMode(gateway);
      await systemResourcesMonitor.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    // Full-bleed red block above the topbar: this gates background work
    // platform-wide, so it renders as a hard warning, not a card.
    <div className="w-full bg-red-600 text-white px-4 md:px-6 py-2 flex items-center gap-3" role="alert">
      <ShieldAlert className="w-4 h-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold">
            {locked
              ? "Safe mode is locked after repeated out-of-memory restarts — background work and new workers are held until it is cleared."
              : "Safe mode is active after a probable out-of-memory restart — background work is held while the system stabilises."}
        </p>
        <p className="text-[11px] text-white/85">
            {locked
              ? since
                ? `Locked since ${since}. If memory is healthy again, clearing resumes normal operation.`
                : "If memory is healthy again, clearing resumes normal operation."
              : expires
                ? `Clears automatically at ${expires}, or clear it now if memory is already healthy.`
                : "Clears automatically shortly, or clear it now if memory is already healthy."}
          {error ? ` — ${error}` : ""}
        </p>
      </div>
      <button
        type="button"
        onClick={() => void onClear()}
        disabled={busy || !gateway}
        className="shrink-0 rounded-md border border-white/60 bg-white/10 px-3 py-1 text-xs font-semibold text-white hover:bg-white/20 disabled:opacity-50"
      >
        {busy ? "Clearing…" : "Clear safe mode"}
      </button>
    </div>
  );
}
