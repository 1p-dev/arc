/**
 * Whether a change to a harness agent's settings takes something from its open
 * sessions, which the runtime then ends so they reopen with the change at the
 * next message (`harnessChangeTightens` in
 * `runtime/src/agents/harness-permissions/settings.ts`, the rule). The page says
 * so beside Apply before the person saves, so it keeps a copy of the rule; the
 * UI cannot import across the wire, and `platform-tests/unit/harness-tightens.parity.test.ts`
 * fails when the copy and the runtime's drift. Plain TypeScript with no imports,
 * so that test can load it.
 */

type TightenableSettings = {
  readOnly: boolean;
  reach: "folder" | "computer";
  machine: string | null;
  routingProfile?: string | null;
  models: readonly string[];
  mcpServers: readonly string[];
};

/** An allowed-models list that now leaves out a model the agent could use before (an empty list is any). */
function narrowsModels(before: readonly string[], after: readonly string[]): boolean {
  return after.length > 0 && (before.length === 0 || before.some((model) => !after.includes(model)));
}

export function harnessChangeTightens(before: TightenableSettings, after: TightenableSettings): boolean {
  return (
    (!before.readOnly && after.readOnly) ||
    (before.reach === "computer" && after.reach !== "computer") ||
    before.machine !== after.machine ||
    (before.routingProfile ?? null) !== (after.routingProfile ?? null) ||
    narrowsModels(before.models, after.models) ||
    before.mcpServers.some((name) => !after.mcpServers.includes(name))
  );
}

/** The line beside Apply when applying ends the agent's open sessions. */
export const HARNESS_RESTART_NOTE = "Saving restarts its open sessions at their next message.";
