import { useId, useMemo, useState } from "react";
import { LogIn } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { joinShare } from "@/gateway/sharesApi";
import { rosterName } from "@/lib/a2a-connections";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { useAgentList } from "@/monitors/hooks";

import { ConnectionsSection } from "./ConnectionsSection";
import { RowAction } from "./RowAction";

const SELECT_CLASS =
  "h-11 min-w-0 max-w-full rounded-full border border-border bg-card px-3 text-xs focus:outline-none focus:ring-1 focus:ring-ring sm:h-8";

/**
 * Join from a link: one paste box for every kind of share link another
 * installation sends (private-repo/1p/plans/shared-documents/ D1, lanes/fold.md F3, F10).
 *
 * The RUNTIME reads the link (`shares.join`) and says what it was. A chat
 * invite's link joins the hosted chat at once, over an agent this installation
 * is already connected to, and the new chat opens. A files share's link asks
 * its owner, and the share appears above as waiting for the owner's host; the
 * agent picked here is the one that will hold it. A refusal stays on screen in
 * the page's own words for the runtime's code, because it tells the person
 * what to do next (ask for a new link, or connect to the agent first).
 */
export function JoinFromLinkSection({ onChanged }: { onChanged: () => Promise<void> }) {
  const gateway = useGateway();
  const navigate = useNavigate();
  const roster = useAgentList();
  const linkId = useId();
  const agentId = useId();
  const [link, setLink] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const empty = !link.trim();

  // Agents that run here: an imported agent cannot hold a share.
  const local = useMemo(() => roster.filter((agent) => agent.executionKind !== "a2a"), [roster]);
  const holder = picked ?? local.find((agent) => agent.isDefault)?.id ?? local[0]?.id ?? "";

  const join = async () => {
    setJoining(true);
    setRefused(null);
    setWaiting(null);
    try {
      const answer = await joinShare(gateway, { link: link.trim(), ...(holder ? { agentId: holder } : {}) });
      setLink("");
      if (answer.kind === "chat" && typeof answer.sessionKey === "string") {
        // The agent as this installation calls it: its roster row, which the
        // operator may have renamed, before the name on the other side's card.
        const imported = typeof answer.importedAgentId === "string" ? answer.importedAgentId : "";
        const named = rosterName(roster.find((agent) => agent.id === imported));
        const name = named ?? (typeof answer.agentName === "string" ? answer.agentName : null);
        toast.success(name ? `Joined ${name}'s chat.` : "Joined the chat.");
        navigate(chatPathForSessionKey(answer.sessionKey));
        return;
      }
      const share = answer.share && typeof answer.share === "object" ? (answer.share as Record<string, unknown>) : null;
      const host = typeof share?.ownerHost === "string" && share.ownerHost ? share.ownerHost : null;
      // A repeat while the first ask still waits says so (shares.join `alreadyAsked`).
      const lead = answer.alreadyAsked === true ? "Already asked. It is still waiting" : "Asked. It is waiting";
      setWaiting(
        host
          ? `${lead} for ${host} to let you in, and shows above until they do.`
          : `${lead} for its owner to let you in, and shows above until they do.`,
      );
      await onChanged();
    } catch (error) {
      // `ShareRpcError` already carries the page's sentence for the runtime's code.
      setRefused(error instanceof Error ? error.message : String(error));
    } finally {
      setJoining(false);
    }
  };

  return (
    <ConnectionsSection
      title="Join from a link"
      description="Paste a link another installation sent you: a shared set of files, or an invite to a chat with an agent you are already connected to."
    >
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <div className="space-y-1">
          <Label htmlFor={linkId} className="text-xs font-medium text-foreground">
            Link
          </Label>
          <Input
            id={linkId}
            value={link}
            onChange={(event) => setLink(event.target.value)}
            placeholder="Paste the link they sent you"
            autoComplete="off"
            spellCheck={false}
            disabled={joining}
            className="h-11 w-full text-xs sm:h-8"
          />
        </div>
        {local.length > 1 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <label htmlFor={agentId} className="shrink-0">
              Shared files go to:
            </label>
            <select
              id={agentId}
              value={holder}
              onChange={(event) => setPicked(event.target.value)}
              disabled={joining}
              className={SELECT_CLASS}
            >
              {local.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {rosterName(agent) ?? agent.id}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {refused ? (
          <Notice role="alert" tone="danger" accent>
            <NoticeText>{refused}</NoticeText>
          </Notice>
        ) : null}
        <div role="status">
          {waiting ? (
            <Notice tone="info" accent>
              <NoticeText>{waiting}</NoticeText>
            </Notice>
          ) : null}
        </div>
        <div className="flex justify-end">
          <RowAction primary icon={LogIn} busy={joining} disabled={empty || joining} onClick={() => void join()}>
            Join
          </RowAction>
        </div>
      </div>
    </ConnectionsSection>
  );
}
