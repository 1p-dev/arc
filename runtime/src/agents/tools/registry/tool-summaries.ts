/**
 * The judge-facing summary of every tool the catalogue can hold, keyed by exact
 * tool name.
 *
 * The hydrated `context_search` judge reads one short summary per tool (and the
 * tool's size) and decides whether an agent about to do the work in its brief
 * needs the tool attached. A summary says what the tool does in the agent's
 * terms, when it is the tool for the job, who may use it when that matters, and
 * which neighbouring tool is right instead. It is not the schema description,
 * which teaches the model the call.
 *
 * One table instead of a line in 150 factories: the catalogue reads it in one
 * place (`catalog.ts`), for the static mirror rows and for every recorded tool
 * whose factory sets no `summary` of its own. A factory's own `summary` wins,
 * so a tool that wants its own wording can still say it at the source.
 *
 * The families live in `summaries/`, grouped by what the tools are for, so no
 * file grows past what a reader can hold. `tool-summaries.test.ts` pins that
 * every static mirror row and every tool the core install registers has an
 * entry, that no name is claimed twice, and that each entry is one short line.
 * Extension tools are not here: bundled extensions are not recorded in the
 * catalogue, and an operator extension's factory sets its own `summary`.
 */

import { DIAGNOSTIC_AND_RECOVERY_SUMMARIES } from "./summaries/diagnostics-and-recovery.js";
import { FLOW_AND_SURFACE_SUMMARIES } from "./summaries/flows-and-surfaces.js";
import { JOB_AND_AGENT_SUMMARIES } from "./summaries/jobs-and-agents.js";
import { NATIVE_TOOL_SUMMARIES } from "./summaries/native-tools.js";
import { WORKSPACE_AND_KNOWLEDGE_SUMMARIES } from "./summaries/workspaces-and-knowledge.js";

export const TOOL_SUMMARIES: Readonly<Record<string, string>> = {
  ...JOB_AND_AGENT_SUMMARIES,
  ...WORKSPACE_AND_KNOWLEDGE_SUMMARIES,
  ...FLOW_AND_SURFACE_SUMMARIES,
  ...NATIVE_TOOL_SUMMARIES,
  ...DIAGNOSTIC_AND_RECOVERY_SUMMARIES,
};

/**
 * The table's summary for a tool name, or undefined. An own-property lookup, so
 * a name such as `constructor` or `toString` finds nothing instead of a
 * function from `Object.prototype`.
 */
export function tableSummaryFor(name: string): string | undefined {
  return Object.hasOwn(TOOL_SUMMARIES, name) ? TOOL_SUMMARIES[name] : undefined;
}
