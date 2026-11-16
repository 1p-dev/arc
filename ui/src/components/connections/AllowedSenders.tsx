import { useCallback, useEffect, useState } from "react";
import { Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useGateway } from "@/gateway/hooks";

type AllowedSender = { id: string; label?: string };

/**
 * Who may message one account of a channel's bot, as approved through pairing, each with Remove.
 * Pairing approves a sender for the account they wrote to, so the list and Remove are that
 * account's: without it the gateway reads and writes the default account alone, and a sender
 * approved on a second bot never shows and cannot be removed. `accountName` heads the list when the
 * channel has several accounts. Senders approved before names were kept show their id. `refreshKey`
 * reads the list again, after an approval.
 */
export function AllowedSenders({
  channel,
  accountId,
  accountName,
  refreshKey = 0,
}: {
  channel: string;
  accountId?: string;
  accountName?: string;
  refreshKey?: number;
}) {
  const gw = useGateway();
  const [entries, setEntries] = useState<AllowedSender[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await gw.request("channel.allow.list", { channel, ...(accountId ? { accountId } : {}) });
    if (res.ok) setEntries((res.payload as { entries?: AllowedSender[] }).entries ?? []);
  }, [accountId, channel, gw]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const remove = async (entry: AllowedSender) => {
    setBusy(entry.id);
    const res = await gw.request("channel.allow.remove", {
      channel,
      id: entry.id,
      ...(accountId ? { accountId } : {}),
    });
    setBusy(null);
    const who = entry.label ?? entry.id;
    if (!res.ok) {
      toast.error("Could not remove", { description: res.error?.message });
      return;
    }
    toast.success(`${who} can no longer message it`);
    await load();
  };

  if (entries.length === 0) return null;
  const heading = accountName ? `Who can message ${accountName}` : "Who can message it";
  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">{heading}</div>
      <ul className="flex flex-wrap gap-1.5" aria-label={heading}>
        {entries.map((entry) => (
          <li key={entry.id} className="inline-flex items-center gap-1 rounded-full bg-muted py-0.5 pl-2.5 pr-1 text-xs">
            <span className={entry.label ? "" : "font-mono"}>{entry.label ?? entry.id}</span>
            <Button
              size="sm"
              variant="ghost"
              className="h-5 w-5 rounded-full p-0"
              disabled={busy !== null}
              aria-label={`Remove ${entry.label ?? entry.id}`}
              onClick={() => void remove(entry)}
            >
              {busy === entry.id
                ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                : <X className="h-3 w-3" aria-hidden="true" />}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
