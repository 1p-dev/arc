import { Globe, Lock, SquareCode, Unplug, type LucideIcon } from "lucide-react";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import type { AgentEntry } from "@/monitors/agents";

/**
 * The agents that don't speak in a chat, and why: the same agents `agentSupportsSpokenReplies` leaves out, each with its
 * reason, for its line in the Voice page's list, its pane there and Chat settings.
 */
export type NotVoiced = "remote" | "passthrough" | "sandboxed" | "harness";

export const NOT_VOICED: Readonly<Record<NotVoiced, { icon: LucideIcon; line: string; text: string }>> = {
  remote: {
    icon: Globe,
    line: "Set where it runs",
    text: "Its voice is set on the installation it runs on.",
  },
  passthrough: {
    icon: Unplug,
    line: "Doesn’t speak: relay only",
    text: "It only relays to its model, so it does not speak replies or take calls.",
  },
  sandboxed: {
    icon: Lock,
    line: "Doesn’t speak: sandboxed",
    text: "Sandboxed: it does not speak replies or take calls in a chat.",
  },
  harness: {
    icon: SquareCode,
    line: "Doesn’t speak: coding harness",
    text: "It runs on a coding harness, which does not speak replies or take calls.",
  },
};

/**
 * Whether an agent's voice is set here. A sandboxed agent speaks in no chat of this app, but its spoken replies on a
 * channel take its own voice, so that one can still be chosen.
 */
export function voiceIsSetHere(reason: NotVoiced | null): boolean {
  return reason === null || reason === "sandboxed";
}

export function notVoiced(agent: Pick<AgentEntry, "id" | "sandbox" | "executionKind">): NotVoiced | null {
  if (isRemoteAgent(agent)) return "remote";
  if (agent.id === PASSTHROUGH_AGENT_ID) return "passthrough";
  if (agent.sandbox) return "sandboxed";
  return agent.executionKind === "acp" ? "harness" : null;
}
