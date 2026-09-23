// The small line under the new-chat greeting that says what kind of agent this
// is, when that changes what it can be asked for.
//
// Two kinds have one: a sandboxed agent, which can only do what its sandbox
// allows, and an imported agent, which runs on the installation that shared it
// (operator, 2026-09-23: "show the point that it's a remote agent with an icon
// like we do for testy"). An agent cannot be both. Each is decided on what the
// roster SAID: `sandbox` for the first and the execution kind for the second, so
// a row the roster left undescribed is never called remote.
//
// The installation is named the way the Connections page names it (`peerName`:
// the label somebody gave it, else the host it answers at, never an id). The
// line holds its space, invisible, until the name is known, so the greeting
// does not move when the list answers.
import { useEffect, useState } from "react";
import { Link2 } from "lucide-react";

import { AgentAvatarLock } from "@/components/AgentAvatarLock";
import { a2aImportedList } from "@/gateway/a2aApi";
import { useGateway } from "@/gateway/hooks";
import {
  A2A_UNNAMED_INSTALLATION,
  importedAgentInstallationName,
  newChatRemoteAgentNote,
} from "@/lib/a2a-connections";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import type { AgentEntry } from "@/monitors/agents";
import { cn } from "@/lib/utils";

/** What the installation hosting this imported agent is called, once the imported list has answered. */
function useImportedAgentInstallationName(agentId: string | undefined): string | undefined {
  const gateway = useGateway();
  const [named, setNamed] = useState<{ agentId: string; name: string } | null>(null);
  useEffect(() => {
    if (!agentId) return;
    let live = true;
    a2aImportedList(gateway).then(
      (listed) => {
        if (live) setNamed({ agentId, name: importedAgentInstallationName(listed, agentId) });
      },
      () => {
        if (live) setNamed({ agentId, name: A2A_UNNAMED_INSTALLATION });
      },
    );
    return () => {
      live = false;
    };
  }, [gateway, agentId]);
  return named && named.agentId === agentId ? named.name : undefined;
}

export function NewChatAgentNote({
  agent,
  visible,
}: {
  agent: Pick<AgentEntry, "id" | "sandbox" | "executionKind"> | null | undefined;
  /** Held behind the greeting's font gate, or it would sit alone above an invisible greeting. */
  visible: boolean;
}) {
  const remote = isRemoteAgent(agent);
  const installationName = useImportedAgentInstallationName(remote ? agent?.id : undefined);
  const lineClass = "mt-3 flex items-center justify-center gap-1.5 text-xs text-muted-foreground transition-opacity duration-300";

  if (remote) {
    return (
      <div
        className={cn(lineClass, visible && installationName ? "opacity-100" : "opacity-0")}
        data-new-chat-remote-agent-note="true"
      >
        <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" data-icon="link-2" />
        <span>{newChatRemoteAgentNote(installationName ?? A2A_UNNAMED_INSTALLATION)}</span>
      </div>
    );
  }

  // Sandboxed agents are locked to the tools their sandbox block allows, so say
  // plainly what this one can be asked for. Same gold lock the agents list and
  // the agent page badge an avatar with, set inline here: the badge's ring and
  // shadow exist to lift it off a photograph and only muddy it on a plain
  // background.
  if (agent?.sandbox) {
    return (
      <div className={cn(lineClass, visible ? "opacity-100" : "opacity-0")}>
        <AgentAvatarLock size="sm" className="!static shrink-0 border-0 shadow-none" />
        <span>This is a sandboxed agent: it can only do tasks you have allowed.</span>
      </div>
    );
  }

  return null;
}
