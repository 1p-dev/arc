import { REMOTE_AGENT_CONTROL_REASON } from "@/lib/a2a-connections";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { isRemoteAgentExecutionKind, type AgentExecutionKind } from "@/lib/agentExecutionKind";

export const ENGRAM_AGENT_ID = "engram";

/** Engram is coordinator-owned and cannot be selected as an ordinary chat target. */
export function canChatWithAgent(agentId: string | null | undefined): agentId is string {
  return Boolean(agentId) && agentId !== ENGRAM_AGENT_ID;
}

export function filterChatCapableAgents<T extends { id: string }>(agents: readonly T[]): T[] {
  return agents.filter((agent) => canChatWithAgent(agent.id));
}

/**
 * Whether an agent can act on anything the composer's media controls produce.
 *
 * Attachments, voice messages, speak-back and voice calls all end in a tool
 * call -- reading a file, transcribing audio, speaking a reply, holding a live
 * session. Two kinds of agent have no tools to answer with: passthrough, which
 * is a bare relay to the model, and a sandboxed agent, which is locked to the
 * tools its `sandbox` block allows and never these. Offering the controls there
 * produces a message the agent cannot act on, so they are not rendered.
 *
 * An agent on another installation is the third: it has nothing of this one's,
 * so it cannot hear a recording here or speak. FILES are the exception and have
 * their own question below: they travel to it.
 */
export function agentSupportsComposerMedia(
  agent: { id: string; sandbox?: boolean; executionKind?: AgentExecutionKind } | null | undefined,
): boolean {
  if (!agent) return true;
  return agent.id !== PASSTHROUGH_AGENT_ID && !agent.sandbox && !isRemoteAgent(agent);
}

/**
 * Whether the composer's attachment control should be offered for this agent.
 *
 * A file attached in a chat with an agent on another installation is uploaded
 * here and TRAVELS to it: the gateway offers it to the other instance and it
 * arrives in an inbox folder there. So a shared agent takes attachments, while
 * passthrough and a sandboxed agent still do not, for the reason above.
 */
export function agentSupportsComposerAttachments(
  agent: { id: string; sandbox?: boolean; executionKind?: AgentExecutionKind } | null | undefined,
): boolean {
  if (!agent) return true;
  return agent.id !== PASSTHROUGH_AGENT_ID && !agent.sandbox;
}

/** Reserved agents may expose existing transcripts without accepting new chats. */
export function canBrowseAgentSessions(agentId: string | null | undefined): agentId is string {
  return Boolean(agentId);
}

export function filterSessionBrowsableAgents<T extends { id: string }>(agents: readonly T[]): T[] {
  return agents.filter((agent) => canBrowseAgentSessions(agent.id));
}

export function isEngramSession(
  sessionKey: string,
  agentId?: string | null,
): boolean {
  const keyAgentId = /^agent:([^:]+):/.exec(sessionKey)?.[1];
  return agentId === ENGRAM_AGENT_ID || keyAgentId === ENGRAM_AGENT_ID;
}

/**
 * ACP coding-harness child sessions (`agent:<id>:acp:<uuid>`). The harness is
 * an external process: it cannot receive webchat messages, so its transcript
 * is browse-only. Interact with it from the parent chat that spawned it. Same
 * structural-key classifier the monitors use.
 */
export function isAcpHarnessSession(sessionKey: string | null | undefined): boolean {
  return Boolean(sessionKey?.includes(":acp:"));
}

/**
 * An agent whose turns run on a paired installation, not on this one.
 *
 * Read from the execution kind the roster already carries, never from the id or
 * the name: the kind is a decision the runtime made and sent, and re-deriving
 * it from a naming convention here is how the UI ends up calling a local agent
 * remote after somebody renames something.
 */
export function isRemoteAgent(
  agent: { executionKind?: AgentExecutionKind } | null | undefined,
): boolean {
  return agent?.executionKind !== undefined && isRemoteAgentExecutionKind(agent.executionKind);
}

/**
 * An agent the roster has SAID runs on this instance.
 *
 * Deliberately not `!isRemoteAgent(agent)`, and this is the whole point: a row
 * with no execution kind is neither local nor remote, it is undescribed, and
 * the two ways one reaches a page both produce a row that would otherwise pass
 * for local. The gateway leaves the kind off an id it cannot classify, and a
 * health ping rebuilds the roster from an event that carries no roster facts at
 * all. Asking "is it remote" and taking the false branch as permission hands a
 * host-owned agent this instance's controls; asking this instead withholds them
 * until something authoritative has answered.
 *
 * Every surface that offers a local-only affordance -- the host-owned tabs on
 * the detail page, the publish picker -- asks this one function, so there is
 * one place to change if the answer ever grows a third state.
 */
export function agentRunsLocally(
  agent: { executionKind?: AgentExecutionKind } | null | undefined,
): boolean {
  return agent?.executionKind !== undefined && !isRemoteAgentExecutionKind(agent.executionKind);
}

/** Detail tabs whose whole content is a control the host instance owns. */
const REMOTE_HIDDEN_TABS = ["Skills", "Workspace", "Task", "Advanced"] as const;

/**
 * What the page says when it cannot tell whose agent this is.
 *
 * Not the shared-agent sentence: that one states as fact that another
 * installation owns the controls, and here we do not know that. This says the
 * true thing, which is that the answer has not arrived.
 */
export const UNCLASSIFIED_AGENT_CONTROL_REASON =
  "The roster has not said where this agent runs, so controls another instance may own stay hidden until it does.";

export type RemoteAgentControlPolicy = {
  /** True only when the roster said the agent runs elsewhere. Undescribed is not remote. */
  remote: boolean;
  /** Hidden rather than disabled: every control on them belongs to the host. */
  hiddenTabs: readonly string[];
  /** Why, in the operator's words. `null` when nothing is hidden. */
  reason: string | null;
};

/**
 * What a shared agent's page may offer.
 *
 * Model, effort, tools, files and memory are all set by the instance that hosts
 * the agent, and each of them lives wholly inside one of these tabs, so the
 * honest thing is to take the tab away and say why once, rather than to show
 * five controls that would either lie or fail. Info and Projects stay: a shared
 * agent can be organised into local projects, and membership grants it no local
 * resource access (`planning/a2a-agent-sharing/docs/access.md`).
 *
 * The rule is hide-with-a-reason and not hide-quietly. `dev-skills/ui-design`
 * is firm that a missing control produces "where did it go"; the reason is
 * rendered beside the tabs, from the one sentence in `lib/a2a-connections.ts`
 * that every surface saying this says.
 */
export function remoteAgentControlPolicy(
  agent: { executionKind?: AgentExecutionKind } | null | undefined,
): RemoteAgentControlPolicy {
  if (isRemoteAgent(agent)) {
    return { remote: true, hiddenTabs: REMOTE_HIDDEN_TABS, reason: REMOTE_AGENT_CONTROL_REASON };
  }
  // The gate is "the roster said local", not "the roster did not say remote".
  // An undescribed agent takes the same withholding -- the tabs it would gain
  // are model, tools, files and memory, every one of which either belongs to
  // another installation or does not exist here, and offering them on a guess
  // is how a shared agent gets local controls the one moment the roster is
  // behind.
  if (agentRunsLocally(agent)) return { remote: false, hiddenTabs: [], reason: null };
  return { remote: false, hiddenTabs: REMOTE_HIDDEN_TABS, reason: UNCLASSIFIED_AGENT_CONTROL_REASON };
}

export type AgentDetailAccess = {
  reserved: boolean;
  editableIdentity: boolean;
  showChat: boolean;
  showTagsEditor: boolean;
  topTabs: readonly string[] | null;
  advancedTabs: readonly string[] | null;
};

const ENGRAM_ACCESS: AgentDetailAccess = {
  reserved: true,
  editableIdentity: false,
  showChat: false,
  showTagsEditor: false,
  topTabs: ["Advanced"],
  advancedTabs: ["models"],
};

const ORDINARY_ACCESS: AgentDetailAccess = {
  reserved: false,
  editableIdentity: true,
  showChat: true,
  showTagsEditor: true,
  topTabs: null,
  advancedTabs: null,
};

/** Engram exposes static identity and Model Routing as its sole control. */
export function agentDetailAccess(agentId: string | undefined): AgentDetailAccess {
  return agentId === ENGRAM_AGENT_ID ? ENGRAM_ACCESS : ORDINARY_ACCESS;
}
