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
import {
  SHARING_FORM_CLASS,
  SHARING_HINT_CLASS,
  SHARING_INPUT_CLASS,
  SHARING_LABEL_CLASS,
  SHARING_SELECT_CLASS,
} from "./sharing-page-classes";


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
  const headingId = useId();
  const linkId = useId();
  const agentId = useId();
  const agentHintId = useId();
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
      headingId={headingId}
      title="Join from a link"
      description="Paste a link another installation sent you: files their agent and yours will work on together, or an invite into a chat with an agent you are already paired with."
    >
      <div className={SHARING_FORM_CLASS}>
        <div className="space-y-1.5">
          <Label htmlFor={linkId} className={SHARING_LABEL_CLASS}>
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
            className={SHARING_INPUT_CLASS}
          />
        </div>
        {local.length > 1 ? (
          <div className="space-y-1.5">
            <label htmlFor={agentId} className={SHARING_LABEL_CLASS}>
              Shared files go to
            </label>
            <select
              id={agentId}
              value={holder}
              onChange={(event) => setPicked(event.target.value)}
              disabled={joining}
              aria-describedby={agentHintId}
              className={`${SHARING_SELECT_CLASS} block w-full sm:w-72`}
            >
              {local.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {rosterName(agent) ?? agent.id}
                </option>
              ))}
            </select>
            <p id={agentHintId} className={SHARING_HINT_CLASS}>
              The agent here that keeps the files and works on them. A chat invite ignores it.
            </p>
          </div>
        ) : null}
        {refused ? (
          <Notice role="alert" tone="danger" accent>
            <NoticeText>{refused}</NoticeText>
          </Notice>
        ) : null}
        {/* No margin of its own, so the empty region takes no room. */}
        <div role="status" className="!mt-0">
          {waiting ? (
            <Notice tone="info" accent className="mt-4">
              <NoticeText>{waiting}</NoticeText>
            </Notice>
          ) : null}
        </div>
        <div className="flex justify-end">
          <RowAction
            primary
            icon={LogIn}
            className="w-full sm:w-auto"
            busy={joining}
            disabled={empty || joining}
            onClick={() => void join()}
          >
            Join
          </RowAction>
        </div>
      </div>
    </ConnectionsSection>
  );
}
