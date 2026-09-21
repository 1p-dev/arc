import { useCallback, useMemo, useState } from "react";
import { Check, Eye, KeyRound, Loader2, Send } from "lucide-react";
import { toast } from "sonner";

import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ShareCard } from "@/components/a2a/ShareCard";
import { a2aPairClaim, a2aPairCode, a2aPairPoll, a2aPairRequest, a2aSharePreview } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useNow } from "@/hooks/useNow";
import { a2aRefusalSentence } from "@/lib/a2a-refusals";
import {
  peerName,
  publicationCard,
  shortKeyId,
  type A2aPairingRequestRow,
  type A2aPeerRow,
  type A2aPublicationRow,
  type A2aShareCard as A2aShareCardData,
} from "@/lib/a2a-connections";
import { copyText } from "@/lib/copy-text";
import { formatLocalInstant, formatTimeUntil } from "@/lib/duration";

/** While a code is on screen, ask the other side whether it has been accepted. */
const STATUS_POLL_MS = 5_000;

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
 * TWO CALLS WHERE THERE USED TO BE ONE, AND THE PERSON IS BETWEEN THEM.
 * `a2a.pair.poll` asks the other installation whether somebody there has
 * approved, and runs on a beat while a code is showing; it imports nothing.
 * `a2a.pair.claim` finishes the import, and only a press of the button below
 * makes it. That is not ceremony: this page used to claim by itself within five
 * seconds of an UNSIGNED reply saying "approved", so the code the person was
 * reading out protected the OTHER side and nothing on this one -- anybody who
 * owned the link they were given could answer both calls and land an agent in
 * the roster mid-sentence. The code is compared at both ends or it is
 * decoration, which is what RFC 6189 says and what `m.sas.v1` does.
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
  /** The card behind the pasted link, fetched by the RUNTIME. Never by this page. */
  const [preview, setPreview] = useState<{ url: string; card: A2aShareCardData } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [codes, setCodes] = useState<Record<string, { code: string; expiresAtMs: number }>>({});
  /** The address each request was started from, echoed back by the runtime. */
  const [askedUrls, setAskedUrls] = useState<Record<string, string>>({});
  /** Requests the other side says are approved. Nothing is imported until the person confirms. */
  const [approved, setApproved] = useState<Record<string, true>>({});
  /** Where the answer was not "yes" or "not yet": shown on the row rather than as a toast that goes. */
  const [warnings, setWarnings] = useState<Record<string, string>>({});

  const outgoing = useMemo(() => requests.filter((row) => row.holdsCode), [requests]);
  const showingCodeFor = useMemo(
    () => outgoing.filter((row) => codes[row.requestId] !== undefined).map((row) => row.requestId),
    [outgoing, codes],
  );

  const forget = useCallback((requestId: string) => {
    setCodes((current) => {
      const next = { ...current };
      delete next[requestId];
      return next;
    });
    setApproved((current) => {
      const next = { ...current };
      delete next[requestId];
      return next;
    });
  }, []);

  /**
   * Ask, and only ask. A `pending` answer is not an error and a repeated one is
   * not news, so the beat says nothing; the row is what changes.
   */
  const poll = useCallback(
    async (requestId: string, options?: { quiet?: boolean }) => {
      try {
        const result = await a2aPairPoll(gateway, requestId);
        setWarnings((current) => {
          const next = { ...current };
          delete next[requestId];
          return next;
        });
        if (result.state === "approved") {
          setApproved((current) => ({ ...current, [requestId]: true }));
          return;
        }
        setApproved((current) => {
          const next = { ...current };
          delete next[requestId];
          return next;
        });
        if (!options?.quiet) toast.message("Not approved yet. Ask them to enter the code.");
      } catch (e) {
        const said = a2aRefusalSentence(e instanceof Error ? e.message : String(e));
        // A refusal on this beat is worth keeping on the row: one of them means
        // somebody may be in the middle, and a toast is gone in four seconds.
        setWarnings((current) => ({ ...current, [requestId]: said }));
        setApproved((current) => {
          const next = { ...current };
          delete next[requestId];
          return next;
        });
        if (!options?.quiet) toast.error(said);
      }
    },
    [gateway],
  );

  /**
   * The person says the other person accepted the code. This is the import.
   *
   * Never called on a timer and never called from the poll: it is a press, and
   * the sentence above the button is what it means.
   */
  const confirm = useCallback(
    async (requestId: string) => {
      setBusyId(requestId);
      try {
        const result = await a2aPairClaim(gateway, requestId);
        if (result.state === "approved") {
          forget(requestId);
          toast.success("Done. The agent is in your list now.");
        } else {
          toast.message("They have not entered the code yet. Wait until they tell you they have.");
        }
        await onChanged();
      } catch (e) {
        const said = a2aRefusalSentence(e instanceof Error ? e.message : String(e));
        setWarnings((current) => ({ ...current, [requestId]: said }));
        toast.error(said);
        await onChanged();
      } finally {
        setBusyId(null);
      }
    },
    [gateway, onChanged, forget],
  );

  useVisiblePolling(
    () => {
      for (const requestId of showingCodeFor) void poll(requestId, { quiet: true });
    },
    showingCodeFor.length > 0,
    STATUS_POLL_MS,
  );

  /**
   * Look at the card behind the link before asking for anything.
   *
   * THE RUNTIME FETCHES IT, not this page: a browser fetch would be the
   * operator's own machine calling a stranger's host the moment they pasted a
   * link, with their address and the timing of their reading. It discloses
   * nothing and grants nothing, so the button is safe to press as often as the
   * person likes.
   */
  const look = async () => {
    const target = url.trim();
    if (!target) return;
    setPreviewing(true);
    try {
      const result = await a2aSharePreview(gateway, target);
      setPreview({ url: result.url, card: result.card });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      setPreview(null);
    } finally {
      setPreviewing(false);
    }
  };

  const ask = async () => {
    // The link the preview PARSED, when there is one, so the request goes to
    // the same place the card came from rather than to whatever whitespace or
    // suffix is still in the box.
    const target = preview?.url ?? url.trim();
    if (!target) return;
    setAsking(true);
    try {
      const name = label.trim();
      const result = await a2aPairRequest(gateway, { url: target, ...(name ? { label: name } : {}) });
      setUrl("");
      setLabel("");
      setPreview(null);
      // Defensively: the schema promises a request, and a reply that somehow
      // has none must not throw from inside a state updater, where React
      // reports it as an unhandled error with no way back to this line.
      const requestId = result.request?.requestId;
      if (!requestId) {
        toast.error("That installation answered without a request to follow up. Try the link again.");
        await onChanged();
        return;
      }
      setAskedUrls((current) => ({ ...current, [requestId]: result.cardUrl }));
      toast.success("Asked. Show the code and read it out to them.");
      await onChanged();
      await revealCode(requestId);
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
      description="Paste a link someone sent you. Easy gives you a short code to read out to them. They enter it on their side, tell you it was accepted, and you finish it here. The code only means something if both of you check it."
    >
      {/* The URL gets its own line. Three controls abreast collapsed it to
          about fifty pixels once the assist panel was open, which is the
          ordinary case on this page: a paste target you cannot read back. */}
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <Input
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            // The card belongs to the link it was fetched for. Editing the box
            // drops it rather than leaving a face over a different address.
            setPreview(null);
          }}
          onBlur={() => void look()}
          placeholder="Paste the link they sent you"
          aria-label="Link they sent you"
          disabled={asking}
          className="h-11 w-full text-xs sm:h-8"
        />

        {/* THE CARD, BEFORE THE ASK. Present as an empty live region before it
            has anything to say, so a screen reader announces the card when it
            arrives rather than mounting silently with it. */}
        <div role="status" aria-live="polite">
          {previewing ? (
            <p className="text-[11px] text-muted-foreground">Looking at that link…</p>
          ) : preview ? (
            <ShareCard
              card={preview.card}
              direction="import"
              compact
              footnote="Asking sends them a request. Nothing happens until somebody there approves it with a code you read out."
            />
          ) : null}
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="Your name for them (optional)"
            aria-label="Your name for them"
            disabled={asking}
            className="h-11 min-w-0 flex-1 text-xs sm:h-8"
          />
          {preview ? null : (
            <Button
              variant="outline"
              size="sm"
              className="h-11 shrink-0 text-xs sm:h-8"
              disabled={!url.trim() || previewing || asking}
              onClick={() => void look()}
            >
              {previewing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Eye aria-hidden="true" />}
              Look at the link
            </Button>
          )}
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
            const theySaidYes = approved[row.requestId] === true;
            const warning = warnings[row.requestId];
            return (
              <li
                key={row.requestId}
                className="rounded-lg border border-border border-l-4 border-l-amber-400 bg-card p-3 dark:border-l-amber-500"
                data-a2a-request={row.requestId}
              >
                <ShareCard
                  card={publicationCard(publication)}
                  direction="import"
                  compact
                  className="border-0 bg-transparent p-0"
                  footnote={
                    <>
                      on {peerName(peer, row.granteePeerId)}
                      {peer ? ` · ${shortKeyId(peer.keyId)}` : ""}
                    </>
                  }
                />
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
                      {/* WHAT TO ASK THEM, in the words to use. The code is
                          only worth anything if it is compared at both ends,
                          and this is the sentence that makes the person do the
                          comparing rather than watch a spinner. */}
                      <p className="mt-2 text-[11px] text-muted-foreground">
                        Stay on the call. Ask them: did a request from you arrive, and did this code go in? If they
                        say there is no request waiting on their side, stop here and do not finish it. You are not
                        talking to their installation.
                      </p>
                    </div>
                  ) : null}
                </div>

                {/* The other side has said yes. Nothing has been imported: the
                    press below is the second half of the comparison, and the
                    text says what it is confirming rather than "continue". */}
                {theySaidYes ? (
                  <div
                    role="status"
                    aria-live="polite"
                    className="mt-2 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-3"
                  >
                    <p className="text-xs font-medium text-foreground">They have approved on their side.</p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      Only finish this if they have told you, on this call, that the code you read out is the one they
                      accepted. Nothing is added to your list until you do.
                    </p>
                    <Button
                      size="sm"
                      className="mt-2 h-8 text-xs"
                      disabled={busyId === row.requestId}
                      onClick={() => void confirm(row.requestId)}
                    >
                      {busyId === row.requestId ? (
                        <Loader2 className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Check aria-hidden="true" />
                      )}
                      They said the code was accepted
                    </Button>
                  </div>
                ) : null}

                {warning ? (
                  <p role="alert" className="mt-2 text-[11px] text-destructive">
                    {warning}
                  </p>
                ) : null}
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
                    onClick={() => void poll(row.requestId)}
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
