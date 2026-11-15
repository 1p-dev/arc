import { useCallback, useId, useMemo, useState } from "react";
import { Send } from "lucide-react";
import { toast } from "sonner";

import { AskForAccessForm } from "@/components/connections/AskForAccessForm";
import { SectionCount } from "@/components/SectionHeader";
import { ConnectionsEmpty, ConnectionsList, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { OutgoingRequestRow } from "@/components/connections/OutgoingRequestRow";
import { isIncomingRequest } from "@/components/connections/tabs";
import {
  A2aRpcError,
  a2aPairClaim,
  a2aPairCode,
  a2aPairPoll,
  a2aPairRequest,
  a2aSharePreview,
} from "@/gateway/a2aApi";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useNow } from "@/hooks/useNow";
import { a2aRefusalSentence } from "@/lib/a2a-refusals";
import {
  counterpartPeerId,
  peerName,
  type A2aPairingRequestRow,
  type A2aPeerRow,
  type A2aPublicationRow,
  type A2aShareCard as A2aShareCardData,
} from "@/lib/a2a-connections";
import { Notice, NoticeText } from "@/components/ui/notice";

/** The host of an origin the runtime sent, or undefined when it will not parse. */
function hostOfOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  try {
    return new URL(origin).host || undefined;
  } catch {
    return undefined;
  }
}

/** While a code is on screen, ask the other side whether it has been accepted. */
const STATUS_POLL_MS = 5_000;

/**
 * Asking another installation for access, and handing over the code that lets
 * the person there say yes.
 *
 * The code comes from `a2a.pair.code` and from nowhere else. It is never on a
 * list row, so this section fetches it for one request when the person asks to
 * see it. It is a SECRET THIS INSTALLATION MINTED (pairing wire 4): the other
 * installation never has it, the person sends it to their friend, and the
 * friend pastes it in on their own Requests tab.
 *
 * THE PAGE FINISHES BY ITSELF, AND THAT IS SAFE NOW. `a2a.pair.poll` runs on a
 * beat while a code is showing and reports `approved` only once the other
 * installation has PROVED it holds the code; `a2a.pair.claim` then asks and
 * verifies again before anything is imported. For a day this page made a
 * person press a button between the two, because an `approved` was then the
 * peer's unsigned word and anybody who owned the link could say it. A forged
 * link never learns the code, so it cannot make the proof, so it cannot
 * complete, whoever or whatever asks: the press protected nothing any more and
 * is gone.
 *
 * What a wrong link looks like from here is a refusal on the beat
 * (`peer_unproven`), kept on the row and not in a toast, and after a few of
 * them the runtime ends the request. The row goes with it, so that last
 * sentence is kept above the list where it cannot vanish with the row.
 */
export function RequestAccessSection({
  requests,
  peerById,
  publicationById,
  peerHostById,
  onChanged,
}: {
  requests: A2aPairingRequestRow[];
  peerById: Map<string, A2aPeerRow>;
  publicationById: Map<string, A2aPublicationRow>;
  peerHostById: Map<string, string>;
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const project = useProjectOptional();
  /**
   * The project the person is in, so an agent they import lands there and not
   * in the default project. None when projects are off or they are looking at
   * all of them, which files it in the default project as before.
   */
  const importProjectId = project?.enabled ? project.requireProjectId() : null;
  const now = useNow(15_000).getTime();
  const headingId = useId();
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
  /** Where the answer was not "yes" or "not yet": shown on the row rather than as a toast that goes. */
  const [warnings, setWarnings] = useState<Record<string, string>>({});
  /** What the runtime said when it ENDED a request, which takes the row and its warning away. */
  const [ended, setEnded] = useState<string | null>(null);

  const outgoing = useMemo(() => requests.filter((row) => !isIncomingRequest(row)), [requests]);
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
  }, []);

  /**
   * A refusal from the poll or the claim, kept where it can be read.
   *
   * On the row, because one of them means the link did not lead where the code
   * went and a toast is gone in four seconds. Branching on the runtime's TOKEN
   * and never on its words: `unknown_request` and `expired` mean the row is
   * gone here as well, and `peer_unproven_ended` means the runtime has just
   * deleted it, so those are said above the list and the lists are read again.
   */
  const refused = useCallback(
    async (requestId: string, error: unknown, options?: { quiet?: boolean }) => {
      const said = a2aRefusalSentence(error instanceof Error ? error.message : String(error));
      const reason = error instanceof A2aRpcError ? error.reason : undefined;
      setWarnings((current) => ({ ...current, [requestId]: said }));
      if (reason === "peer_unproven_ended" || reason === "unknown_request" || reason === "expired") {
        forget(requestId);
        setEnded(said);
        await onChanged();
      }
      if (!options?.quiet) toast.error(said);
    },
    [forget, onChanged],
  );

  /**
   * Ask the other installation, and FINISH when it has proved a yes.
   *
   * A `pending` answer is not an error and a repeated one is not news, so the
   * beat says nothing. `approved` reaches this page only with the other side's
   * proof verified, and the claim verifies it again before it imports, so there
   * is nothing here for a person to confirm and nothing a timer can get wrong.
   */
  const poll = useCallback(
    async (requestId: string, options?: { quiet?: boolean }) => {
      try {
        const asked = await a2aPairPoll(gateway, requestId);
        setWarnings((current) => {
          const next = { ...current };
          delete next[requestId];
          return next;
        });
        if (asked.state !== "approved") {
          if (!options?.quiet) toast.message("Not approved yet. They still have to paste the code in.");
          return;
        }
        setBusyId(requestId);
        const result = await a2aPairClaim(gateway, requestId, importProjectId);
        if (result.state === "approved") {
          forget(requestId);
          toast.success("Done. The agent is in your list now.");
          await onChanged();
        }
      } catch (e) {
        await refused(requestId, e, options);
      } finally {
        setBusyId((current) => (current === requestId ? null : current));
      }
    },
    [gateway, importProjectId, onChanged, forget, refused],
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
      setEnded(null);
      toast.success("Asked. Copy the code and send it to them.");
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
      headingId={headingId}
      title="Agents you have asked for"
      count={outgoing.length > 0 ? <SectionCount value={outgoing.length} label="waiting" /> : undefined}
      description="Paste a pairing link someone sent you. Player One gives you a code to send them, in a message only they will read. They paste it in on their side, and the agent arrives here by itself. A link that leads anywhere but their installation cannot finish, because only the person you sent the code to can enter it."
    >
      <AskForAccessForm
        url={url}
        label={label}
        preview={preview?.card ?? null}
        previewing={previewing}
        asking={asking}
        onUrlChange={(next) => {
          setUrl(next);
          // The card belongs to the link it was fetched for. Editing the box
          // drops it rather than leaving a face over a different address.
          setPreview(null);
        }}
        onLabelChange={setLabel}
        onLook={() => void look()}
        onAsk={() => void ask()}
      />

      {ended ? (
        <Notice role="alert" tone="danger" accent>
          <NoticeText>{ended}</NoticeText>
        </Notice>
      ) : null}

      {outgoing.length === 0 ? (
        <ConnectionsEmpty icon={Send} title="You have not asked anyone for an agent">
          Paste a link above and ask. The request waits here, with its code, until the other person approves it.
        </ConnectionsEmpty>
      ) : (
        <ConnectionsList label="Agents you have asked for">
          {outgoing.map((row) => {
            // The installation that was ASKED. A request we started names no
            // publication and no peer until the other side has proved itself,
            // so what the row can say is where the link led, from the
            // request's own row.
            const publication = publicationById.get(row.publicationId);
            const hostPeerId = counterpartPeerId(row, publication);
            const peer = peerById.get(hostPeerId);
            return (
              <OutgoingRequestRow
                key={row.requestId}
                row={row}
                hostName={peerName(peer, peerHostById.get(hostPeerId) ?? hostOfOrigin(row.askedOrigin))}
                publication={publication}
                now={now}
                askedUrl={askedUrls[row.requestId] ?? row.askedOrigin}
                shown={codes[row.requestId]}
                warning={warnings[row.requestId]}
                busy={busyId === row.requestId}
                onReveal={() => void revealCode(row.requestId)}
                onPoll={() => void poll(row.requestId)}
              />
            );
          })}
        </ConnectionsList>
      )}
    </ConnectionsSection>
  );
}
