import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";

/**
 * The composer's placeholder: what you are writing to.
 *
 * `agent` is the agent THIS chat talks to, resolved from the whole roster
 * (`resolveChatAgent`), never the project-scoped selection. That selection can
 * hold another agent: a chat of an agent outside the project's list fell back
 * to the list's first entry, and agent-test-1's chat read "Write to
 * Coordinator..." (#790). Same cause as the voice controls in #747.
 */
export function composerPlaceholder(params: {
  forge: boolean;
  flowEdit: boolean;
  /** The coding harness's display name, when this is a harness chat. */
  acpHarnessName?: string | null;
  agent: { id: string; name?: string } | undefined;
}): string {
  if (params.forge) return "Write to the forge...";
  if (params.flowEdit) return "Edit this flow...";
  if (params.acpHarnessName) return `Message ${params.acpHarnessName}...`;
  // Passthrough is a bare relay to the model rather than an agent, and its own
  // id means nothing to the operator; the greeting already names the model.
  if (params.agent?.id === PASSTHROUGH_AGENT_ID) return "Write here...";
  const name = params.agent ? params.agent.name || params.agent.id : "Agent";
  return `Write to ${name}...`;
}
