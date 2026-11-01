import { useId, useMemo, useRef, useState } from "react";
import { Link2, Share, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { ShareCard } from "@/components/a2a/ShareCard";
import { AgentPicker } from "@/components/AgentPicker";
import { ConnectionsEmpty, ConnectionsSection } from "@/components/connections/ConnectionsSection";
import { RowAction } from "@/components/connections/RowAction";
import { useConfirmDialog } from "@/components/connections/useConfirmDialog";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { a2aPublish, a2aUnpublish } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import {
  A2A_NEUTRAL_SHARE_NAME,
  A2A_SHARE_DESCRIPTION_MAX_CHARS,
  A2A_SHARE_NAME_MAX_CHARS,
  isSharedPublication,
  ownPublicationAgent,
  publicationCard,
  publicationName,
  sharedAsWords,
  type A2aPublicationRow,
  type A2aShareCard as A2aShareCardData,
} from "@/lib/a2a-connections";
import { agentRunsLocally } from "@/lib/agent-detail-policy";
import { useAgentList } from "@/monitors/hooks";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { useOrderedProjects } from "@/hooks/useOrderedProjects";

const NO_PROJECTS: Array<{ id: string; name: string }> = [];

import { ShareLink } from "./ShareLink";
import { Notice, NoticeTitle } from "@/components/ui/notice";

const SELECT_CLASS =
  "h-11 min-w-0 max-w-full rounded-full border border-border bg-card px-3 text-xs focus:outline-none focus:ring-1 focus:ring-ring sm:h-8";

/**
 * "New chats go to: [project]", for one shared agent.
 *
 * The publisher's choice of where chats with this agent land on THIS side, a
 * paired connection's and a public link visitor's alike. The runtime files a
 * chat in the default project when the publication names none or names a
 * project that has since gone, so that is what is shown for both.
 */
function NewChatsProjectSelect({
  id,
  rows,
  value,
  onChange,
  disabled,
}: {
  id: string;
  /** The project tree's rows; a native option cannot be padded, so a child is indented with spaces. */
  rows: Array<{ project: { id: string; name: string }; depth: number }>;
  value: string;
  onChange: (projectId: string) => void;
  disabled?: boolean;
}) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2" data-a2a-new-chats-project={id}>
      <label htmlFor={id} className="shrink-0">
        New chats go to:
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        className={SELECT_CLASS}
      >
        {rows.map(({ project, depth }) => (
          <option key={project.id} value={project.id}>
            {"\u00a0\u00a0\u00a0".repeat(depth)}
            {project.name}
          </option>
        ))}
      </select>
    </span>
  );
}

/** The project a publication's new chats go to, as the runtime resolves it. */
function newChatsProjectId(projectId: string | undefined, projects: Array<{ id: string }>): string {
  return projectId && projects.some((project) => project.id === projectId) ? projectId : DEFAULT_PROJECT_ID;
}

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
  const nameId = useId();
  const descriptionId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const { confirm, dialog } = useConfirmDialog();
  const [agentId, setAgentId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [freshUrl, setFreshUrl] = useState<string | null>(null);
  const projectContext = useProjectOptional();
  // Only offered where projects are on. The list is the one the rest of the UI
  // uses, default project included.
  // In the selector's tree and order: children under their parent, each level
  // pinned and then most recently used.
  const projectRows = useOrderedProjects(projectContext?.enabled ? projectContext.projects : NO_PROJECTS);
  const projects = useMemo(() => projectRows.map((row) => row.project), [projectRows]);
  const newChatsFormId = useId();
  /** The form's choice. Empty until touched, which means the project the person is in. */
  const [formProjectId, setFormProjectId] = useState("");
  const formProject = newChatsProjectId(formProjectId || projectContext?.requireProjectId() || undefined, projects);

  // Shared ones only. An agent whose sharing was stopped keeps its row for the
  // approvals and chats that point at it, with no link; it leaves this list and
  // goes back to the picker, and publishing it again gives it a new link.
  const ours = useMemo(() => publications.filter(isSharedPublication), [publications]);
  // Publishing offers an agent this instance HOSTS, so the test is the positive
  // one. The old `!== "a2a"` read the vocabulary itself, which made this a
  // second owner of the decision, and it answered "yes, local" for a roster row
  // whose kind had not arrived -- offering to share an agent we cannot say we
  // run.
  const localAgents = useMemo(() => roster.filter((agent) => agentRunsLocally(agent)), [roster]);
  const alreadyPublished = useMemo(() => ours.map((row) => row.hostAgentId), [ours]);
  const chosen = useMemo(() => localAgents.find((agent) => agent.id === agentId), [localAgents, agentId]);
  // Why there is nothing to pick, when there is nothing to pick. A picker that
  // opens on "No agents available" says what and not why.
  const nothingToPublish =
    localAgents.length === 0
      ? "No agent runs on this installation yet, so there is nothing to share. An agent that was shared with you cannot be passed on."
      : localAgents.every((agent) => alreadyPublished.includes(agent.id))
        ? "Every agent that runs here is already shared. Its link is below."
        : null;

  /**
   * The card as the other person will see it, from what is on screen.
   *
   * The PICTURE is the chosen agent's own, which is the ruling's default face
   * for a share, and the preview is where an operator finds that out -- before
   * a link exists rather than after they have sent one. It is drawn from the
   * agent itself (`agent={chosen}` below), so the face here is the one this
   * agent wears everywhere else on this installation.
   */
  const preview: A2aShareCardData = {
    displayName: displayName.trim() || chosen?.name?.trim() || A2A_NEUTRAL_SHARE_NAME,
    ...(description.trim() ? { description: description.trim() } : {}),
    fetched: true,
  };
  // ONLY A PICTURE FILE TRAVELS. An agent with no picture of its own wears a
  // generated face here, which this installation does not send: the other side
  // generates its own. Said, because the sentence above the preview promises
  // "the picture" and for this agent that would not be true.
  const chosenHasNoPicture = Boolean(chosen) && !chosen?.identity?.avatarUrl;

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
          : {
              displayName: displayName.trim(),
              description: description.trim(),
              ...(projects.length > 0 && formProject !== DEFAULT_PROJECT_ID ? { projectId: formProject } : {}),
            }),
        ...(options?.newLink ? { newLink: true } : {}),
      });
      setFreshUrl(result.shareUrl);
      if (!options?.row) {
        setAgentId("");
        setDisplayName("");
        setDescription("");
        setFormProjectId("");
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

  const newLink = async (row: A2aPublicationRow) => {
    const go = await confirm({
      title: `Give ${publicationName(row, roster)} a new link?`,
      description:
        "The link you have sent out stops opening straight away. People you have already approved keep their access.",
      action: "New link",
    });
    if (go) await publish({ row, newLink: true });
  };

  /** Move where new chats with a shared agent land. Chats it already has stay where they are. */
  const moveNewChats = async (row: A2aPublicationRow, projectId: string) => {
    const name = publicationName(row, roster);
    const target = projects.find((project) => project.id === projectId)?.name ?? "the default project";
    setBusyId(row.publicationId);
    try {
      // Present-but-null is the reset: the default project is not stamped on
      // the row, it is what a row with none resolves to.
      await a2aPublish(gateway, {
        agentId: row.hostAgentId,
        projectId: projectId === DEFAULT_PROJECT_ID ? null : projectId,
      });
      toast.success(`New chats with ${name} go to ${target}.`);
      await onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const unpublish = async (row: A2aPublicationRow) => {
    const name = publicationName(row, roster);
    const go = await confirm({
      title: `Stop sharing ${name}?`,
      description:
        "The link stops working, and anyone already using it loses access straight away. Anything they have already received stays with them.",
      action: "Stop sharing",
    });
    if (!go) return;
    setBusyId(row.publicationId);
    try {
      const result = await a2aUnpublish(gateway, row.publicationId);
      toast.success(
        result.revokedGrants > 0
          ? `Stopped sharing ${name}. ${result.revokedGrants} ${result.revokedGrants === 1 ? "connection" : "connections"} ended. Choose it above to share it again.`
          : `Stopped sharing ${name}. Choose it above to share it again.`,
      );
      setFreshUrl(null);
      await onChanged();
      // The row is gone, and the control that had focus went with it.
      heading.current?.focus();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ConnectionsSection
      title="Agents you share"
      description="Publish one of your agents to get a link. The link alone gives nobody access: they ask, then you approve with a code they send you."
      headingRef={heading}
    >
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <div className="min-w-0">
          <AgentPicker
            agents={localAgents}
            value={agentId}
            onChange={setAgentId}
            excludeIds={alreadyPublished}
            placeholder="Choose an agent"
            disabled={publishing || nothingToPublish !== null}
          />
          {nothingToPublish ? (
            <p className="mt-1 text-[11px] text-muted-foreground" data-a2a-publish-blocked="true">
              {nothingToPublish}
            </p>
          ) : null}
        </div>
        <div className="space-y-1">
          <Label htmlFor={nameId} className="text-xs font-medium text-foreground">
            Name they see <span className="font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id={nameId}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder={chosen?.name?.trim() || "The agent's own name"}
            maxLength={A2A_SHARE_NAME_MAX_CHARS}
            disabled={publishing}
            className="h-11 w-full text-xs sm:h-8"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={descriptionId} className="text-xs font-medium text-foreground">
            Description they see <span className="font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Textarea
            id={descriptionId}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="A line about what it does, for the people you share it with"
            maxLength={A2A_SHARE_DESCRIPTION_MAX_CHARS}
            disabled={publishing}
            rows={2}
            className="min-h-0 w-full resize-none text-xs"
          />
        </div>

        {projects.length > 0 ? (
          <div className="text-xs text-muted-foreground">
            <NewChatsProjectSelect
              id={newChatsFormId}
              rows={projectRows}
              value={formProject}
              onChange={setFormProjectId}
              disabled={publishing}
            />
          </div>
        ) : null}

        {agentId ? (
          <div className="space-y-1.5">
            {/* SAID IN PLAIN WORDS, AND SHOWN. Two sentences: what a holder of
                the link can see, and what they cannot do with it. */}
            <p className="text-[11px] text-muted-foreground">
              Anyone with the link sees this card: the name, the picture and the description above. They cannot use
              the agent, see your other agents, or learn anything else about this installation until you approve
              them with a code.
            </p>
            <ShareCard card={preview} agent={chosen} direction="export" compact />
            {chosenHasNoPicture ? (
              <p className="text-[11px] text-muted-foreground" data-a2a-publish-no-picture="true">
                This agent has no picture of its own, so they see a generated face rather than this one. Give the agent
                a picture on its own page if you want it on the card.
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="flex justify-end">
          <RowAction primary icon={Share} busy={publishing} disabled={!agentId || publishing} onClick={() => void publish()}>
            Publish
          </RowAction>
        </div>
      </div>

      {/* Here before it has anything to say, so the link is announced when it
          arrives rather than mounting silently with its region. */}
      <div role="status">
        {freshUrl ? (
          <Notice tone="info" accent>
            <NoticeTitle>Send this link to the other person</NoticeTitle>
            <ShareLink url={freshUrl} label="Link" className="mt-1.5" />
          </Notice>
        ) : null}
      </div>

      {ours.length === 0 ? (
        <ConnectionsEmpty icon={Share} title="You are not sharing any agents">
          Choose an agent above and publish it. You get a link to send to the person you want to share it with.
        </ConnectionsEmpty>
      ) : (
        <ul className="space-y-2">
          {ours.map((row) => {
            // Named as the roster names it, like every other row here. The
            // card's own name is what a holder of the link is shown, and is
            // said under it when it is a different one (for a share nobody
            // named, the neutral name).
            const name = publicationName(row, roster);
            const sharedAs = sharedAsWords(row, name);
            return (
              <li key={row.publicationId} data-a2a-publication={row.publicationId}>
                {/* OUR agent, so its own face: the one the roster, the picker
                    and the chat draw for it. Looked up in the roster, with the
                    bare id while the roster has not answered, which falls back
                    to the same generated face as everywhere else. */}
                <ShareCard
                  card={{ ...publicationCard(row), displayName: name }}
                  agent={ownPublicationAgent(row, roster)}
                  direction="export"
                  footnote={
                    <>
                      {sharedAs ? (
                        <span className="block" data-a2a-publication-shared-as={row.publicationId}>
                          {sharedAs}
                        </span>
                      ) : null}
                      {projects.length > 0 ? (
                        <NewChatsProjectSelect
                          id={`a2a-new-chats-${row.publicationId}`}
                          rows={projectRows}
                          value={newChatsProjectId(row.projectId, projects)}
                          onChange={(projectId) => void moveNewChats(row, projectId)}
                          disabled={busyId === row.publicationId}
                        />
                      ) : null}
                      {row.shareUrl ? (
                        <ShareLink url={row.shareUrl} label="Link" />
                      ) : (
                        "This installation has no public address, so there is no link to give out."
                      )}
                    </>
                  }
                  actions={
                    <>
                      <RowAction
                        icon={Link2}
                        busy={busyId === row.publicationId}
                        disabled={busyId === row.publicationId}
                        onClick={() => void newLink(row)}
                      >
                        New link
                      </RowAction>
                      <RowAction
                        destructive
                        icon={Trash2}
                        disabled={busyId === row.publicationId}
                        onClick={() => void unpublish(row)}
                      >
                        Stop sharing
                      </RowAction>
                    </>
                  }
                />
              </li>
            );
          })}
        </ul>
      )}
      {dialog}
    </ConnectionsSection>
  );
}
