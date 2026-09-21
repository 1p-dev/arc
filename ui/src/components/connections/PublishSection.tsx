import { useMemo, useState } from "react";
import { Link2, Loader2, Share2, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { ShareCard } from "@/components/a2a/ShareCard";
import { AgentPicker } from "@/components/AgentPicker";
import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { a2aPublish, a2aUnpublish } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import {
  A2A_NEUTRAL_SHARE_NAME,
  A2A_SHARE_DESCRIPTION_MAX_CHARS,
  A2A_SHARE_NAME_MAX_CHARS,
  publicationCard,
  publicationName,
  type A2aPublicationRow,
  type A2aShareCard as A2aShareCardData,
} from "@/lib/a2a-connections";
import { agentRunsLocally } from "@/lib/agent-detail-policy";
import { useAgentList } from "@/monitors/hooks";

import { ShareLink } from "./ShareLink";

/**
 * Publishing: offer one of this instance's own agents at a link.
 *
 * Publishing grants nothing. It mints a link to send to a person, who then asks
 * for access and waits for someone here to approve it with a code
 * (`docs/access.md`), and the copy says so rather than leaving an operator to
 * assume a link is a door.
 *
 * WHAT THE LINK DISCLOSES IS SAID BEFORE THE LINK EXISTS, and shown. The
 * operator's ruling of 2026-09-20 is that a person opening a share link should
 * see a proper card -- "should be part of the share done for that share by the
 * operator or agent, not from the remote system's agent info" -- so the profile
 * here is AUTHORED, the preview is the same component the other side renders,
 * and the sentence above it says in plain words what a holder of the link can
 * see and what they cannot do until somebody here approves them.
 *
 * Only agents the roster says run HERE are offered. An imported agent runs on
 * the instance that shared it and re-publishing one would be this instance
 * claiming to host something it does not, so the picker asks the shared
 * execution-kind predicate rather than a naming convention or a hand-written
 * comparison of its own.
 */
export function PublishSection({
  publications,
  onChanged,
}: {
  publications: A2aPublicationRow[];
  onChanged: () => Promise<void>;
}) {
  const gateway = useGateway();
  const roster = useAgentList();
  const [agentId, setAgentId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [freshUrl, setFreshUrl] = useState<string | null>(null);

  const ours = useMemo(() => publications.filter((row) => row.isLocal), [publications]);
  // Publishing offers an agent this instance HOSTS, so the test is the positive
  // one. The old `!== "a2a"` read the vocabulary itself, which made this a
  // second owner of the decision, and it answered "yes, local" for a roster row
  // whose kind had not arrived -- offering to share an agent we cannot say we
  // run.
  const localAgents = useMemo(() => roster.filter((agent) => agentRunsLocally(agent)), [roster]);
  const alreadyPublished = useMemo(() => ours.map((row) => row.hostAgentId), [ours]);
  const chosen = useMemo(() => localAgents.find((agent) => agent.id === agentId), [localAgents, agentId]);

  /**
   * The card exactly as the other person will see it, from what is on screen.
   *
   * The PICTURE is the chosen agent's own, which is the ruling's default face
   * for a share, and the preview is where an operator finds that out -- before
   * a link exists rather than after they have sent one.
   */
  const preview: A2aShareCardData = {
    displayName: displayName.trim() || chosen?.name?.trim() || A2A_NEUTRAL_SHARE_NAME,
    ...(description.trim() ? { description: description.trim() } : {}),
    ...(chosen ? { avatarPath: localAvatarPath(getAgentAvatarUrl(chosen)) } : {}),
    fetched: true,
  };

  const publish = async (options?: { row?: A2aPublicationRow; newLink?: boolean }) => {
    const target = options?.row?.hostAgentId ?? agentId;
    if (!target) return;
    setPublishing(!options?.row);
    setBusyId(options?.row?.publicationId ?? null);
    try {
      const result = await a2aPublish(gateway, {
        agentId: target,
        ...(options?.row
          ? {}
          : { displayName: displayName.trim(), description: description.trim() }),
        ...(options?.newLink ? { newLink: true } : {}),
      });
      setFreshUrl(result.shareUrl);
      if (!options?.row) {
        setAgentId("");
        setDisplayName("");
        setDescription("");
        toast.success("Published. Send the link to the other person.");
      } else {
        toast.success("New link. The old one no longer works.");
      }
      await onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setPublishing(false);
      setBusyId(null);
    }
  };

  const unpublish = async (row: A2aPublicationRow) => {
    const name = publicationName(row, row.publicationId);
    if (
      !window.confirm(
        `Stop sharing ${name}?\n\nThe link stops working, and anyone already using it loses access straight away. Anything they have already received stays with them.`,
      )
    ) {
      return;
    }
    setBusyId(row.publicationId);
    try {
      const result = await a2aUnpublish(gateway, row.publicationId);
      toast.success(
        result.revokedGrants > 0
          ? `Stopped sharing ${name}. ${result.revokedGrants} ${result.revokedGrants === 1 ? "connection" : "connections"} ended.`
          : `Stopped sharing ${name}.`,
      );
      setFreshUrl(null);
      await onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ConnectionsSection
      title="Agents you share"
      description="Publish one of your agents to get a link. The link alone gives nobody access: they ask, then you approve with a code they read out to you."
    >
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <div className="min-w-0">
          <AgentPicker
            agents={localAgents}
            value={agentId}
            onChange={setAgentId}
            excludeIds={alreadyPublished}
            placeholder="Choose an agent"
            disabled={publishing}
          />
        </div>
        <Input
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
          placeholder="Name they see (optional)"
          aria-label="Name they see"
          maxLength={A2A_SHARE_NAME_MAX_CHARS}
          disabled={publishing}
          className="h-11 w-full text-xs sm:h-8"
        />
        <Textarea
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="A line about what it does, for the people you share it with (optional)"
          aria-label="Description they see"
          maxLength={A2A_SHARE_DESCRIPTION_MAX_CHARS}
          disabled={publishing}
          rows={2}
          className="min-h-0 w-full resize-none text-xs"
        />

        {agentId ? (
          <div className="space-y-1.5">
            {/* SAID IN PLAIN WORDS, AND SHOWN. Two sentences: what a holder of
                the link can see, and what they cannot do with it. */}
            <p className="text-[11px] text-muted-foreground">
              Anyone with the link sees this card: the name, the picture and the description above. They cannot use
              the agent, see your other agents, or learn anything else about this installation until you approve
              them with a code.
            </p>
            <ShareCard card={preview} direction="export" compact />
          </div>
        ) : null}

        <div className="flex justify-end">
          <Button
            size="sm"
            className="h-11 shrink-0 text-xs sm:h-8"
            disabled={!agentId || publishing}
            onClick={() => void publish()}
          >
            {publishing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Share2 aria-hidden="true" />}
            Publish
          </Button>
        </div>
      </div>

      {freshUrl ? (
        <div className="rounded-lg border border-border border-l-4 border-l-primary bg-card p-3" role="status">
          <p className="text-xs font-medium text-foreground">Send this link to the other person</p>
          <ShareLink url={freshUrl} label="Link" className="mt-1.5" />
        </div>
      ) : null}

      {ours.length === 0 ? (
        <ConnectionsEmpty>You are not sharing any agents.</ConnectionsEmpty>
      ) : (
        <ul className="space-y-2">
          {ours.map((row) => (
            <li key={row.publicationId} data-a2a-publication={row.publicationId}>
              <ShareCard
                card={publicationCard(row)}
                direction="export"
                footnote={
                  row.shareUrl ? (
                    <ShareLink url={row.shareUrl} label="Link" />
                  ) : (
                    "This installation has no public address, so there is no link to give out."
                  )
                }
                actions={
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 text-xs"
                      disabled={busyId === row.publicationId}
                      onClick={() => void publish({ row, newLink: true })}
                      title="Mint a new link. Anyone holding the old one can no longer open it."
                    >
                      {busyId === row.publicationId ? (
                        <Loader2 className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Link2 aria-hidden="true" />
                      )}
                      New link
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 shrink-0 border-destructive/40 text-xs text-destructive hover:bg-destructive/5 hover:text-destructive"
                      disabled={busyId === row.publicationId}
                      onClick={() => void unpublish(row)}
                    >
                      <Trash2 aria-hidden="true" />
                      Stop sharing
                    </Button>
                  </>
                }
              />
            </li>
          ))}
        </ul>
      )}
    </ConnectionsSection>
  );
}

/**
 * The chosen agent's own face, only when it is a path this installation serves.
 *
 * `getAgentAvatarUrl` falls back to a generated face on a remote service for an
 * agent with no uploaded picture, and putting that in the preview would promise
 * the other side a face this installation is not going to send them. The card
 * draws its own fallback from the name instead, which is what they will get.
 */
function localAvatarPath(url: string): string | undefined {
  if (url.startsWith("/") && !url.startsWith("//")) {
    return url;
  }
  // An absolute URL at this instance's own gateway is still ours: the roster
  // prefixes a stored path with the gateway base when the UI is served from a
  // different origin in development.
  try {
    const parsed = new URL(url, window.location.origin);
    return parsed.pathname.startsWith("/__avatars__") ? `${parsed.pathname}${parsed.search}` : undefined;
  } catch {
    return undefined;
  }
}
