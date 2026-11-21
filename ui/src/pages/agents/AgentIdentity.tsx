import { Shield } from "lucide-react";
import { AgentAvatarLock } from "@/components/AgentAvatarLock";
import { AgentAvatarProviderBadge } from "@/components/AgentAvatarProviderBadge";
import { AgentChatButton } from "@/components/AgentChatButton";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import type { GatewayClient } from "@/gateway/client";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import type { AgentEntry } from "@/monitors/agents";
import { AgentTagsEditor } from "./AgentTagsEditor";
import { AvatarEditable } from "./AvatarEditable";
import { EditableName } from "./EditableName";
import { HarnessRunsOnLine } from "./harness/HarnessRunsOnLine";

export interface AgentIdentityProps {
  agent: AgentEntry;
  name: string;
  avatarUrl?: string;
  emoji?: string;
  color: string;
  gw: GatewayClient;
  isEngram: boolean;
  access: { editableIdentity: boolean; showTagsEditor: boolean; showChat: boolean };
  /** The harness agent's page policy (`lib/harness-agent-features.ts`); null for any other agent. */
  harnessNote?: string | null;
  nameEdit: {
    editing: boolean;
    draft: string;
    saving: boolean;
    onDraftChange: (value: string) => void;
    onEdit: () => void;
    onSave: (value: string) => void;
    onCancel: () => void;
  };
  tags: {
    current: string[];
    all: { tag: string; agentCount: number }[];
    saving: boolean;
    onAdd: (tag: string) => void;
    onRemove: (tag: string) => void;
  };
}

/**
 * Who the agent is: its picture, name, badges, strengths and tags. Where its
 * name and picture are kept is said once, on the Info files' line below. Drawn on the Info tab only, as that tab's title block; every other tab
 * opens straight under the menus (operator, 2026-11-11).
 */
export function AgentIdentity({ agent, name, avatarUrl, emoji, color, gw, isEngram, access, harnessNote, nameEdit, tags }: AgentIdentityProps) {
  const fallback = name[0]?.toUpperCase() ?? "?";
  // The chat button takes the picture's bottom-right corner, so a sandboxed
  // agent's lock moves to the bottom-left while it is there.
  const lockCorner = access.showChat ? "!bottom-1 !left-1 !right-auto" : "!bottom-1 !right-1";

  return (
    <section className="flex items-start gap-4 sm:gap-6" aria-label={`About ${name}`} data-agent-identity="true">
      {/* The wrapper takes the size of whichever picture is showing, so the one
          chat button lands on its corner at both sizes. Two AvatarEditable
          instances rather than a CSS scale: a face is never scaled with a
          transform (ui-surfaces), and the file input's hit area stays true. */}
      <div className="relative shrink-0">
        <div className="sm:hidden">
          <AvatarEditable agentId={agent.id} avatarUrl={avatarUrl} emoji={emoji} fallback={fallback} color={color} gw={gw} size="md" editable={access.editableIdentity} />
          {agent.sandbox ? <AgentAvatarLock size="md" className={lockCorner} /> : null}
          {agent.harness ? <AgentAvatarProviderBadge harness={agent.harness.id} size="md" /> : null}
        </div>
        <div className="hidden sm:block">
          <AvatarEditable agentId={agent.id} avatarUrl={avatarUrl} emoji={emoji} fallback={fallback} color={color} gw={gw} size="lg" editable={access.editableIdentity} />
          {agent.sandbox ? <AgentAvatarLock size="lg" className={lockCorner} /> : null}
          {agent.harness ? <AgentAvatarProviderBadge harness={agent.harness.id} size="lg" /> : null}
        </div>
        {/* On the picture's corner rather than at the end of the name row,
            where the status corner's bell floats on every page. */}
        {access.showChat ? <AgentChatButton agentId={agent.id} agentName={name} /> : null}
      </div>

      <div className="min-w-0 flex-1 space-y-2.5">
        {/* Wraps so a long name pushes its badges to a second line instead of clipping them. */}
        <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
          <EditableName
            name={name}
            editing={nameEdit.editing}
            draft={nameEdit.draft}
            saving={nameEdit.saving}
            onDraftChange={nameEdit.onDraftChange}
            onEdit={nameEdit.onEdit}
            onSave={nameEdit.onSave}
            onCancel={nameEdit.onCancel}
            editable={access.editableIdentity}
          />
          {/* The one page that is ABOUT this agent says whose it is, in the
              same words and component the roster, the pickers and the chat
              cards use. */}
          {isRemoteAgent(agent) ? <RemoteAgentBadge /> : null}
          {isEngram ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
              <Shield className="h-3 w-3" />
              System
            </span>
          ) : null}
          {agent.isDefault ? (
            <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary sm:px-2 sm:text-[11px]">Main agent</span>
          ) : null}
        </div>
        {agent.profile?.strengths ? (
          <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">{agent.profile.strengths}</p>
        ) : null}
        {agent.harness && harnessNote ? (
          <HarnessRunsOnLine agentId={agent.id} harness={agent.harness} note={harnessNote} />
        ) : null}
        {access.showTagsEditor ? (
          <AgentTagsEditor
            currentTags={tags.current}
            allTags={tags.all}
            saving={tags.saving}
            onAdd={tags.onAdd}
            onRemove={tags.onRemove}
          />
        ) : null}
      </div>
    </section>
  );
}
