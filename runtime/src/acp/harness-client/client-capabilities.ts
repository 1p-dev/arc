/**
 * What Arc's client tells a harness's adapter it can do, beyond the files and terminals it never serves: the ACP
 * capabilities a harness's definition says it takes. Data in the definition, read here once, so the shared client
 * names no harness.
 *
 * `subagents`: the harness's own subagents become ACP sessions of their own (the ACP subagents RFD, or the older
 * `subagent_spawned` shape), which Arc shows as helper sessions of the harness chat (`subagent-sessions.ts`).
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";

export function harnessClientCapabilities(definition: HarnessDefinition): Record<string, unknown> {
  // A harness whose subagents come as prefixed steps of the parent (`prefixed-steps`) has no subagent sessions to ask for.
  const form = definition.acp.subagentSessions?.form;
  return form === "rfd" || form === "spawned" ? { subagents: {} } : {};
}
