import { useCallback, useEffect, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useGateway } from "@/gateway/hooks";

type PairingRequest = { id: string; code: string; label?: string; accountId?: string; createdAt: string };

const WATCH_MS = 3_000;

/**
 * Who is waiting to message a channel's bot, each with Approve: the pairing code is already in the
 * request, so no one types it. `watching` checks again every few seconds, while someone is expected
 * to send the bot a first message. A channel with no pairing shows nothing.
 */
export function PairingRequests({
  channel,
  watching = false,
  onApproved,
}: {
  channel: string;
  watching?: boolean;
  onApproved?: (label: string) => void;
}) {
  const gw = useGateway();
  const [requests, setRequests] = useState<PairingRequest[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await gw.request("channel.pair.list", { channel });
    if (res.ok) setRequests((res.payload as { requests?: PairingRequest[] }).requests ?? []);
  }, [channel, gw]);

  useEffect(() => {
    void load();
    if (!watching) return;
    const timer = window.setInterval(() => void load(), WATCH_MS);
    return () => window.clearInterval(timer);
  }, [load, watching]);

  const approve = async (request: PairingRequest) => {
    setBusy(request.id);
    const res = await gw.request("channel.pair.approve", {
      channel,
      code: request.code,
      ...(request.accountId ? { accountId: request.accountId } : {}),
    });
    setBusy(null);
    const who = request.label ?? request.id;
    if (!res.ok) {
      toast.error("Could not approve", { description: res.error?.message });
      return;
    }
    toast.success(`${who} can message it now`);
    onApproved?.(who);
    await load();
  };

  if (requests.length === 0) return null;
  return (
    <ul className="space-y-1.5" aria-label="Waiting for approval">
      {requests.map((request) => (
        <li key={request.id} className="flex items-center gap-2 rounded-md bg-muted/60 px-3 py-2 text-xs">
          <span className="min-w-0 flex-1 truncate">
            <span className="font-medium">{request.label ?? request.id}</span>
            <span className="text-muted-foreground"> wants to message it</span>
          </span>
          <Button size="sm" className="h-7 px-2 text-xs" disabled={busy !== null} onClick={() => void approve(request)}>
            {busy === request.id
              ? <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
              : <Check className="mr-1 h-3 w-3" aria-hidden="true" />}
            Approve
          </Button>
        </li>
      ))}
    </ul>
  );
}
