import { useMemo, useState } from "react";
import { Loader2, Share2, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { AgentPicker } from "@/components/AgentPicker";
import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { a2aPublish, a2aUnpublish } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import { publicationName, type A2aPublicationRow } from "@/lib/a2a-connections";
import { agentRunsLocally } from "@/lib/agent-detail-policy";
import { copyText } from "@/lib/copy-text";
import { useAgentList } from "@/monitors/hooks";

import { ShareLink } from "./ShareLink";

/**
 * Publishing: offer one of this instance's own agents at a URL.
 *
 * Publishing grants nothing. It mints a URL to send to a person, who then asks
 * for access and waits for someone here to approve it with a code
 * (`docs/access.md`), and the copy says so rather than leaving an operator to
 * assume a link is a door.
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

  const publish = async () => {
    if (!agentId) return;
    setPublishing(true);
    try {
      const name = displayName.trim();
      const result = await a2aPublish(gateway, { agentId, ...(name ? { displayName: name } : {}) });
      setFreshUrl(result.shareUrl);
      setAgentId("");
      setDisplayName("");
      toast.success("Published. Send the link to the other person.");
      await onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setPublishing(false);
    }
  };

  const unpublish = async (row: A2aPublicationRow) => {
    const name = publicationName(row, row.publicationId);
    if (
      !window.confirm(
        `Stop sharing ${name}?\n\nAnyone using it loses access straight away. Anything they have already received stays with them.`,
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
      {/* Same shape as the ask row below it, and for the same reason: with the
          assist panel open there is not room for three controls abreast. */}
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
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder="Name they see (optional)"
            aria-label="Name they see"
            disabled={publishing}
            className="h-11 min-w-0 flex-1 text-xs sm:h-8"
          />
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
        <div
          className="rounded-lg border border-border border-l-4 border-l-primary bg-card p-3"
          role="status"
        >
          <p className="text-xs font-medium text-foreground">Send this link to the other person</p>
          <ShareLink url={freshUrl} label="Link" className="mt-1.5" />
        </div>
      ) : null}

      {ours.length === 0 ? (
        <ConnectionsEmpty>You are not sharing any agents.</ConnectionsEmpty>
      ) : (
        <ul className="space-y-2">
          {ours.map((row) => (
            <li
              key={row.publicationId}
              className="rounded-lg border border-border bg-card p-3"
              data-a2a-publication={row.publicationId}
            >
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    {publicationName(row, row.publicationId)}
                  </p>
                  <p className="truncate text-[11px] text-muted-foreground">{row.hostAgentId}</p>
                  {row.cardUrl ? (
                    <ShareLink url={row.cardUrl} label="Link" className="mt-1.5" />
                  ) : (
                    <p className="mt-1.5 text-[11px] text-muted-foreground">
                      This installation did not send back a link for this one.
                    </p>
                  )}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 border-destructive/40 text-xs text-destructive hover:bg-destructive/5 hover:text-destructive"
                  disabled={busyId === row.publicationId}
                  onClick={() => void unpublish(row)}
                >
                  {busyId === row.publicationId ? (
                    <Loader2 className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Trash2 aria-hidden="true" />
                  )}
                  Stop sharing
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </ConnectionsSection>
  );
}
