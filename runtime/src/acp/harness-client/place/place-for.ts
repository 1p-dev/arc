/**
 * The one resolver of where a harness agent's adapter runs (`types.ts`): this installation when its row names no
 * machine, or the computer paired through Sidekick that it names. Today's start target (`start-target.ts`) calls it
 * without the computer's facts, so it refuses only a machine that is no paired computer, as before; given the facts,
 * it also names the computer's kind of place. A Windows computer is named, not refused here: the session's own check
 * (`harness-permissions/computer.ts`) refuses it with its sentence, as it does today, until a Windows place exists.
 * It takes only a type from the permissions index: a value import there made start.ts's and scheduled.ts's lazy
 * imports ineffective in the build (27 Nov 2026), so the platform is read from `machines/platform.ts`.
 */

import type { AgentHarnessRow } from "../../../agents/agent-harness/store.js";
import type { HarnessComputerFacts } from "../../../agents/harness-permissions/index.js";
import { harnessDefinition } from "../../../canon/harnesses/index.js";
import { readMachine } from "../../../machines/store.js";
import { platformOf } from "../../../machines/platform.js";
import type { MachineRecord } from "../../../machines/types.js";
import type { PlaceRef } from "./types.js";

/**
 * Which place's code serves the ref: this installation's, or a computer's through Sidekick, POSIX or Windows. No
 * Windows place exists yet, so a session there is refused by its check.
 */
export type PlaceImplementation = "gateway" | "sidekick-posix" | "sidekick-windows";

export type PlaceChoice =
  | { ok: true; ref: PlaceRef; implementation: PlaceImplementation }
  | { ok: false; error: string };

export function placeFor(params: {
  row: Pick<AgentHarnessRow, "agentId" | "harness" | "machine">;
  readMachine?: (name: string) => MachineRecord | undefined;
  /** What the gateway knows about the computer now (the node registry); left out, its kind is not looked at. */
  facts?: (nodeId: string) => HarnessComputerFacts;
}): PlaceChoice {
  const { row } = params;
  if (row.machine === null) {
    return { ok: true, ref: { kind: "gateway" }, implementation: "gateway" };
  }
  const name = row.machine ?? "";
  const record = (params.readMachine ?? readMachine)(name);
  if (record?.kind !== "sidekick") {
    return {
      ok: false,
      error: `${row.agentId} runs ${harnessDefinition(row.harness).displayName} on ${name}, which is no longer a computer paired through Sidekick in the machines list. The operator can choose another, or this installation, on the agent's page. Nothing was started.`,
    };
  }
  const ref: PlaceRef = { kind: "sidekick", name: record.name, nodeId: record.nodeId };
  const facts = params.facts?.(record.nodeId);
  // A computer that is not connected is refused by the session's own check, with its own sentence, as before.
  if (facts?.connected && platformOf(facts.platform) === "windows") {
    return { ok: true, ref, implementation: "sidekick-windows" };
  }
  return { ok: true, ref, implementation: "sidekick-posix" };
}
