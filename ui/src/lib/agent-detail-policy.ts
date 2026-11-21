import { REMOTE_AGENT_CONTROL_REASON } from "@/lib/a2a-connections";
import { ENGRAM_AGENT_ID, isRequiredSystemAgentId, PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { isRemoteAgentExecutionKind, type AgentExecutionKind } from "@/lib/agentExecutionKind";

/** Engram is coordinator-owned and cannot be selected as an ordinary chat target. */
export function canChatWithAgent(agentId: string | null | undefined): agentId is string {
  return Boolean(agentId) && agentId !== ENGRAM_AGENT_ID;
}

export function filterChatCapableAgents<T extends { id: string }>(agents: readonly T[]): T[] {
  return agents.filter((agent) => canChatWithAgent(agent.id));
}

type ComposerAgent = { id: string; sandbox?: boolean; executionKind?: AgentExecutionKind };

/**
 * Whether the agent can answer Speak Back and calls.
 *
 * Both need the agent's own voice: Speak Back is `audio_say` on every reply and
 * a call holds a live session. Passthrough is a bare relay to the model with no
 * tools, a sandboxed agent is locked to the tools its `sandbox` block allows and
 * never these, and an agent on another installation has nothing of this one's.
 * An agent on a coding harness (`acp`) answers through its harness, which has
 * no Arc voice; spoken replies for it come later (lib/harness-agent-features.ts).
 */
export function agentSupportsSpokenReplies(agent: ComposerAgent | null | undefined): boolean {
  if (!agent) return true;
  return (
    agent.id !== PASSTHROUGH_AGENT_ID && !agent.sandbox && !isRemoteAgent(agent) && agent.executionKind !== "acp"
  );
}

/**
 * Whether the composer offers a voice note (the microphone) for this agent.
 *
 * A voice note asks nothing of the agent: the recording is uploaded into the
 * agent's workspace and the gateway transcribes it before the turn, so the
 * agent receives plain text. A sandboxed agent therefore takes one (#747).
 *
 * The two kinds left out are refused by the send path, not by the agent, and
 * both were checked on a live instance: the append that carries a voice note
 * refuses passthrough, and an agent on another installation has no workspace
 * here for the recording while its send path forwards text without
 * transcribing. Offering the microphone there records a note that never sends.
 */
export function agentSupportsVoiceMessages(agent: ComposerAgent | null | undefined): boolean {
  if (!agent) return true;
  return agent.id !== PASSTHROUGH_AGENT_ID && !isRemoteAgent(agent);
}

/**
 * Whether the composer's attachment control should be offered for this agent.
 *
 * An attachment ends in a tool call that opens the file, which passthrough (no
 * tools) and a sandboxed agent (never this tool) cannot make. A file attached in
 * a chat with an agent on another installation is uploaded here and TRAVELS to
 * it: the gateway offers it to the other instance and it arrives in an inbox
 * folder there. So a shared agent takes attachments.
 */
export function agentSupportsComposerAttachments(agent: ComposerAgent | null | undefined): boolean {
  if (!agent) return true;
  return agent.id !== PASSTHROUGH_AGENT_ID && !agent.sandbox;
}

export type ComposerControls = {
  attachments: boolean;
  voiceMessage: boolean;
  speakBack: boolean;
  voiceCall: boolean;
};

/**
 * Every composer control, decided for one agent. No browser capability enters
 * into it, so every browser shows the same controls for the same chat.
 */
export function composerControlsForAgent(agent: ComposerAgent | null | undefined): ComposerControls {
  const spoken = agentSupportsSpokenReplies(agent);
  return {
    attachments: agentSupportsComposerAttachments(agent),
    voiceMessage: agentSupportsVoiceMessages(agent),
    speakBack: spoken,
    voiceCall: spoken,
  };
}

/**
 * The agent a chat's controls are decided for: the one its session key names,
 * looked up in the whole roster.
 *
 * Not the chat page's selection. That is resolved from the project-scoped list,
 * falls back to a list position when the chat's agent is not in it, and the
 * project scope is stored per browser, so the same chat could get another
 * agent's controls in one browser and its own in another (#747). The selection
 * is used only when the roster does not hold the chat's agent: before the roster
 * arrives, or for an agent that has gone.
 */
export function resolveChatAgent<T extends { id: string }>(
  roster: readonly T[],
  chatAgentId: string | null | undefined,
  fallback: T | undefined,
): T | undefined {
  const own = chatAgentId ? roster.find((agent) => agent.id === chatAgentId) : undefined;
  return own ?? fallback;
}

/**
 * What the composer's agent chip shows: the agent the chat talks to, and which
 * row of the switcher list is marked as current.
 *
 * The chip's list is the project-scoped selection, and its index falls back to
 * a list position when the chat's own agent is not in that list (not linked to
 * the project, or the browser's stored scope is another project). The chip then
 * named that position, usually the Coordinator, in a chat with another agent
 * (#826, the same cause as the placeholder in #790 and the voice controls in
 * #747). `chatAgent` is `resolveChatAgent`'s answer; without one the chip shows
 * the selection, as a blank chat's picker always has. A row is marked current
 * by id, so no row is marked when the chat's agent is not in the list.
 */
export function composerAgentChip<T extends { id: string }>(params: {
  scoped: readonly T[];
  selectedIndex: number;
  chatAgent: T | undefined;
}): { shown: T | undefined; currentId: string | undefined } {
  const shown = params.chatAgent ?? params.scoped[params.selectedIndex];
  return { shown, currentId: shown?.id };
}

/**
 * The agent a blank chat opened on `/chat/<agent-id>` belongs to when the
 * project-scoped list does not hold it.
 *
 * The chat page resolves its agent inside the project scope, so an agent linked
 * only to another project (agent-test-1 lives in the Default project) was not
 * found there, the selection fell back to a list position, and the chat or call
 * started with that agent instead, usually main. The URL names the agent
 * explicitly, so it wins: this finds it in the chat-capable roster. Undefined
 * when there is no route agent or the scoped selection already is it.
 */
export function routeAgentOutsideScope<T extends { id: string }>(params: {
  routeAgentId: string | null;
  scopedSelected: T | undefined;
  roster: readonly T[];
}): T | undefined {
  if (!params.routeAgentId || params.scopedSelected?.id === params.routeAgentId) return undefined;
  return params.roster.find((agent) => agent.id === params.routeAgentId);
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
const REMOTE_HIDDEN_TABS = ["Skills", "Workspace", "Settings", "Advanced"] as const;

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
 * resource access (`private-repo/1p/plans/a2a-agent-sharing/sections/01-identity-pairing.md`).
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

/**
 * What the agent's Permissions tab shows (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 5).
 *
 * - `modes`: the mode control and the programs list; the agent runs commands here.
 * - `sandboxed`: its commands run in its jail, and its real control is its tool list.
 * - `remote`: its permissions are set on the installation it runs on.
 * - `passthrough`: it has no tools and only relays to its model.
 * - `unclassified`: the roster has not said where it runs, so nothing is offered yet.
 *
 * Asked in the same order and on the same facts as the rest of this module:
 * where it runs first (a remote agent's `sandbox` flag describes nothing here),
 * then passthrough, then the jail.
 */
export type AgentPermissionSurface = "modes" | "sandboxed" | "remote" | "passthrough" | "unclassified";

export function agentPermissionSurface(
  agent: { id: string; sandbox?: boolean; executionKind?: AgentExecutionKind } | null | undefined,
): AgentPermissionSurface {
  if (isRemoteAgent(agent)) return "remote";
  if (!agent || !agentRunsLocally(agent)) return "unclassified";
  if (agent.id === PASSTHROUGH_AGENT_ID) return "passthrough";
  if (agent.sandbox) return "sandboxed";
  return "modes";
}

export type AgentDetailAccess = {
  reserved: boolean;
  editableIdentity: boolean;
  showChat: boolean;
  showTagsEditor: boolean;
  topTabs: readonly string[] | null;
  settingsTabs: readonly string[] | null;
};

const ENGRAM_ACCESS: AgentDetailAccess = {
  reserved: true,
  editableIdentity: false,
  showChat: false,
  showTagsEditor: false,
  topTabs: ["Settings"],
  settingsTabs: ["models"],
};

const ORDINARY_ACCESS: AgentDetailAccess = {
  reserved: false,
  editableIdentity: true,
  showChat: true,
  showTagsEditor: true,
  topTabs: null,
  settingsTabs: null,
};

/** Engram exposes static identity and Model Routing as its sole control. */
export function agentDetailAccess(agentId: string | undefined): AgentDetailAccess {
  return agentId === ENGRAM_AGENT_ID ? ENGRAM_ACCESS : ORDINARY_ACCESS;
}

export type DangerousActions = {
  delete: boolean;
  /** One line for why Delete is not offered, or null when it is. */
  note: string | null;
};

/**
 * What the agent page's Dangerous section offers this agent: Delete, or a line
 * that says why not.
 *
 * The main agent says so first, whatever else is true of it. The main agent and a
 * system agent are never deleted. The gateway refuses the same cases, so a missing
 * button is never a gap a script can walk through. A system agent is one of the
 * fixed ids the gateway names, never one the System tag is found on: the tag also
 * sits on agents the gateway deletes, and they keep their Delete button.
 *
 * There is no Make main agent here. The gateway has no method to back one, and the
 * operator ruled the button out (2026-11-12).
 */
export function allowedDangerousActions(agent: {
  id: string;
  isDefault?: boolean;
  harness?: { id: string };
}): DangerousActions {
  if (agent.isDefault) {
    return { delete: false, note: "This is the main agent, so it cannot be deleted." };
  }
  // A harness agent under its harness's own name is one Arc seeds (`claude`,
  // `codex`): every other agent is refused a harness's name when it is made,
  // and the gateway refuses to delete these, whose harness chats are filed
  // under them.
  if (agent.harness && agent.id === agent.harness.id) {
    return {
      delete: false,
      note: "This is one of Arc's own harness agents: its harness chats are filed under it, so it cannot be deleted.",
    };
  }
  if (isRequiredSystemAgentId(agent.id)) {
    return {
      delete: false,
      note: "This is a system agent. Player One relies on it, so it cannot be deleted.",
    };
  }
  return { delete: true, note: null };
}
