import { useCallback, useEffect, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useGateway } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { cn } from "@/lib/utils";

type PairingRequest = { id: string; code: string; label?: string; accountId?: string; createdAt: string };

const WATCH_MS = 3_000;
const NON_OWNER_CHANNELS = new Set(["email", "irc", "internet-relay-chat"]);

/**
 * Who is waiting to message a channel's bot, each with Approve: the pairing code is already in the
 * request, so no one types it. `watching` checks again every few seconds, while someone is expected
 * to send the bot a first message. A channel with no pairing shows nothing.
 */
export function PairingRequests({
  channel,
  watching = false,
  allowSetAsOwner = false,
  flush = false,
  onApproved,
}: {
  channel: string;
  watching?: boolean;
  /** Offer a checkbox to add the approved sender to `commands.ownerAllowFrom`. */
  allowSetAsOwner?: boolean;
  /** The list stands in a card, so each person is a row under a line, not a box. */
  flush?: boolean;
  onApproved?: (label: string) => void;
}) {
  const gw = useGateway();
  const [requests, setRequests] = useState<PairingRequest[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const canNameOwner = allowSetAsOwner && !NON_OWNER_CHANNELS.has(channel.trim().toLowerCase());
  const [setAsOwner, setSetAsOwner] = useState(false);

  const load = useCallback(async () => {
    const res = await gw.request("channel.pair.list", { channel });
    if (res.ok) setRequests((res.payload as { requests?: PairingRequest[] }).requests ?? []);
  }, [channel, gw]);

  useEffect(() => {
    void load();
  }, [load]);

  useVisiblePolling(() => {
    void load();
  }, watching, WATCH_MS);

  const approve = async (request: PairingRequest) => {
    setBusy(request.id);
    const shouldNameOwner = canNameOwner && setAsOwner;
    const res = await gw.request("channel.pair.approve", {
      channel,
      code: request.code,
      ...(request.accountId ? { accountId: request.accountId } : {}),
      ...(shouldNameOwner ? { setAsOwner: true } : {}),
    });
    setBusy(null);
    const who = request.label ?? request.id;
    if (!res.ok) {
      toast.error("Could not approve", { description: res.error?.message });
      return;
    }
    setSetAsOwner(false);
    toast.success(shouldNameOwner ? `${who} can message it now (named as owner)` : `${who} can message it now`);
    onApproved?.(who);
    await load();
  };

  if (requests.length === 0) return null;
  return (
    <div className="space-y-2">
      <ul className="space-y-1.5" aria-label="Waiting for approval">
        {requests.map((request) => (
          <li
            key={request.id}
            className={cn(
              "flex items-center gap-2 text-xs",
              flush ? "border-t border-[hsl(var(--divider))] pt-1.5" : "rounded-md bg-muted/60 px-3 py-2",
            )}
          >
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
      {canNameOwner && (
        <label className="flex cursor-pointer items-center gap-2 px-1 text-xs text-muted-foreground">
          <Checkbox
            checked={setAsOwner}
            onCheckedChange={(checked) => setSetAsOwner(checked === true)}
          />
          <span>This is me: let this account run owner commands</span>
        </label>
      )}
    </div>
  );
}
