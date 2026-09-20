import { useCallback, useMemo, useState } from "react";
import { KeyRound, Loader2, Send } from "lucide-react";
import { toast } from "sonner";

import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { a2aPairClaim, a2aPairCode, a2aPairRequest } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useNow } from "@/hooks/useNow";
import {
  peerName,
  publicationName,
  shortKeyId,
  type A2aPairingRequestRow,
  type A2aPeerRow,
  type A2aPublicationRow,
} from "@/lib/a2a-connections";
import { copyText } from "@/lib/copy-text";
import { formatLocalInstant, formatTimeUntil } from "@/lib/duration";

/** While a code is on screen, ask the other side whether it has been accepted. */
const CLAIM_POLL_MS = 5_000;

/**
 * Asking another instance for access, and reading out the code that proves it
 * is really you asking.
 *
 * The code comes from `a2a.pair.code` and from nowhere else. It is never on a
 * list row, so this section fetches it for one request when the person asks to
 * see it, and the call is made by the page because the runtime refuses it to
 * anything that is not an authenticated person: there is deliberately no path
 * by which an agent could put this on screen.
 *
 * Once the other side approves, `a2a.pair.claim` finishes the import. It is
 * polled only while a code is showing -- that is exactly the minute in which
 * the answer changes, and the call reaches across the network to the peer, so
 * it is not something to run on a page-wide beat.
 */
export function RequestAccessSection({
  requests,
  peerById,
  publicationById,
  onChanged,
}: {
  requests: A2aPairingRequestRow[];
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const now = useNow(15_000).getTime();
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [asking, setAsking] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [codes, setCodes] = useState<Record<string, { code: string; expiresAtMs: number }>>({});
  /** The address each request was started from, echoed back by the runtime. */
  const [askedUrls, setAskedUrls] = useState<Record<string, string>>({});

  const outgoing = useMemo(() => requests.filter((row) => row.holdsCode), [requests]);
  const showingCodeFor = useMemo(
    () => outgoing.filter((row) => codes[row.requestId] !== undefined).map((row) => row.requestId),
    [outgoing, codes],
  );

  const claim = useCallback(
    async (requestId: string, options?: { quiet?: boolean }) => {
      try {
        const result = await a2aPairClaim(gateway, requestId);
        if (result.state === "approved") {
          setCodes((current) => {
            const next = { ...current };
            delete next[requestId];
            return next;
          });
          toast.success("Approved. The agent is in your list now.");
          await onChanged();
          return;
        }
        if (options?.quiet) return;
        if (result.state === "pending") toast.message("Not approved yet. Ask them to enter the code.");
        else if (result.state === "expired") toast.error("The code ran out. Ask again to get a new one.");
        else toast.error("They turned this request down.");
        await onChanged();
      } catch (e) {
        if (!options?.quiet) toast.error(e instanceof Error ? e.message : String(e));
      }
    },
    [gateway, onChanged],
  );

  useVisiblePolling(
    () => {
      for (const requestId of showingCodeFor) void claim(requestId, { quiet: true });
    },
    showingCodeFor.length > 0,
    CLAIM_POLL_MS,
  );

  const ask = async () => {
    const target = url.trim();
    if (!target) return;
    setAsking(true);
    try {
      const name = label.trim();
      const result = await a2aPairRequest(gateway, { url: target, ...(name ? { label: name } : {}) });
      setUrl("");
      setLabel("");
      setAskedUrls((current) => ({ ...current, [result.request.requestId]: result.cardUrl }));
      toast.success("Asked. Show the code and read it out to them.");
      await onChanged();
      await revealCode(result.request.requestId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setAsking(false);
    }
  };

  const revealCode = async (requestId: string) => {
    setBusyId(requestId);
    try {
      const result = await a2aPairCode(gateway, requestId);
      setCodes((current) => ({
        ...current,
        [requestId]: { code: result.code, expiresAtMs: result.expiresAtMs },
      }));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ConnectionsSection
      title="Agents you have asked for"
      description="Paste a link someone sent you. Easy gives you a short code to read out to them; they enter it on their side and the agent appears in your list."
    >
      {/* The URL gets its own line. Three controls abreast collapsed it to
          about fifty pixels once the assist panel was open, which is the
          ordinary case on this page: a paste target you cannot read back. */}
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <Input
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="Paste the link they sent you"
          aria-label="Link they sent you"
          disabled={asking}
          className="h-11 w-full text-xs sm:h-8"
        />
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="Your name for them (optional)"
            aria-label="Your name for them"
            disabled={asking}
            className="h-11 min-w-0 flex-1 text-xs sm:h-8"
          />
          <Button
            size="sm"
            className="h-11 shrink-0 text-xs sm:h-8"
            disabled={!url.trim() || asking}
            onClick={() => void ask()}
          >
            {asking ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Send aria-hidden="true" />}
            Ask for access
          </Button>
        </div>
      </div>

      {outgoing.length === 0 ? (
        <ConnectionsEmpty>You have not asked anyone for an agent.</ConnectionsEmpty>
      ) : (
        <ul className="space-y-2">
          {outgoing.map((row) => {
            const peer = peerById.get(row.granteePeerId);
            const publication = publicationById.get(row.publicationId);
            const remaining = formatTimeUntil(row.expiresAtMs, now);
            const shown = codes[row.requestId];
            return (
              <li
                key={row.requestId}
                className="rounded-lg border border-border border-l-4 border-l-amber-400 bg-card p-3 dark:border-l-amber-500"
                data-a2a-request={row.requestId}
              >
                <p className="text-sm font-medium text-foreground">
                  {publicationName(publication, row.publicationId)}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  on {peerName(peer, row.granteePeerId)}
                  {peer ? ` · ${shortKeyId(peer.keyId)}` : ""}
                </p>
                {askedUrls[row.requestId] ?? publication?.cardUrl ? (
                  <p className="truncate text-[11px] text-muted-foreground" title={askedUrls[row.requestId] ?? publication?.cardUrl}>
                    {askedUrls[row.requestId] ?? publication?.cardUrl}
                  </p>
                ) : null}
                <p className="text-[11px] text-muted-foreground" title={formatLocalInstant(row.expiresAtMs)}>
                  {remaining ? `Code good for another ${remaining}` : "The code has run out"}
                </p>
                {/* Present before it has anything to say, so a screen reader
                    announces the code when it arrives rather than mounting
                    silently with it. */}
                <div role="status" aria-live="polite" className="mt-2">
                  {shown ? (
                    <div className="rounded-md bg-muted/50 p-3">
                      <p className="text-[11px] text-muted-foreground">Read this out to them</p>
                      <p className="font-mono text-xl font-semibold tracking-[0.2em] text-foreground" translate="no">
                        {shown.code}
                      </p>
                      <p
                        className="mt-0.5 text-[11px] text-muted-foreground"
                        title={formatLocalInstant(shown.expiresAtMs)}
                      >
                        {formatTimeUntil(shown.expiresAtMs, now)
                          ? `Runs out in ${formatTimeUntil(shown.expiresAtMs, now)}`
                          : "Run out. Ask again for a new one."}
                      </p>
                    </div>
                  ) : null}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {shown ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 text-xs"
                      onClick={() => copyText(shown.code, "Code")}
                    >
                      Copy code
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      className="h-8 text-xs"
                      disabled={busyId === row.requestId}
                      onClick={() => void revealCode(row.requestId)}
                    >
                      {busyId === row.requestId ? (
                        <Loader2 className="animate-spin" aria-hidden="true" />
                      ) : (
                        <KeyRound aria-hidden="true" />
                      )}
                      Show the code
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={() => void claim(row.requestId)}
                  >
                    Check if they approved
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </ConnectionsSection>
  );
}
