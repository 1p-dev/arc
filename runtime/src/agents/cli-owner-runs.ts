/**
 * Runs the owner started through a door whose turn origin does not read as his (`agents/turn-origin.ts`), marked by
 * that door, in this process, for as long as the run lasts. Read only by the check for a model that runs as a program
 * on this computer (`agents/cli-owner-turn.ts`): the tool gate and the inside rule never read it, so a mark gives a run
 * no tool, device or session it would not have without one. Each door marks a run id it made itself, new and random,
 * which no caller chose.
 */

/** Which door marked the run. */
export type CliOwnerRunDoor =
  /** `1p agent` typed on this computer (`commands/agent-via-gateway.ts`). */
  | { kind: "local-command" }
  /** The owner's own browser voice call (`gateway/openai-http.ts`). */
  | { kind: "browser-voice" }
  /** `rt.ask_agent` from a run of a flow the owner or one of his agents built (`flow-cli-door.ts`). */
  | { kind: "flow-ask" }
  /**
   * A heartbeat run in its own session (`infra/sentry-runner.ts`): judged as the heartbeat of the session it is for,
   * so it is the owner's exactly when a heartbeat there would be.
   */
  | { kind: "isolated-heartbeat"; forSessionKey: string };

const marks = new Map<string, CliOwnerRunDoor>();

/** Marks a run until the returned release is called. A run id already marked keeps its first mark. */
export function markCliOwnerRun(runId: string, door: CliOwnerRunDoor): () => void {
  const id = runId.trim();
  if (!id || marks.has(id)) {
    return () => undefined;
  }
  marks.set(id, door);
  return () => {
    if (marks.get(id) === door) {
      marks.delete(id);
    }
  };
}

/** The door that marked this run, if one did. */
export function cliOwnerRunDoor(runId: string | undefined): CliOwnerRunDoor | undefined {
  const id = runId?.trim();
  return id ? marks.get(id) : undefined;
}

/** Test seam. */
export function resetCliOwnerRunsForTest(): void {
  marks.clear();
  refusedRuns.clear();
}

/** How long a run's refusal is remembered for the failure that may follow it. */
const REFUSAL_MEMORY_MS = 30 * 60 * 1000;

/** Runs whose model that runs as a program here was refused for their turn, by run id, with when. */
const refusedRuns = new Map<string, number>();

/**
 * Records, as it happens, that a run's model that runs as a program here was refused for its turn
 * (`agents/cli-runner.ts`), so a failure reply — whichever model the run ends on — reads as one neutral sentence
 * (or an empty answer when a streamed `/v1` caller's stream has already closed).
 */
export function noteCliRunRefused(runId: string | undefined, nowMs = Date.now()): void {
  const id = runId?.trim();
  if (!id) {
    return;
  }
  for (const [key, at] of refusedRuns) {
    if (nowMs - at > REFUSAL_MEMORY_MS) {
      refusedRuns.delete(key);
    }
  }
  refusedRuns.set(id, nowMs);
}

/** Whether this run's model that runs as a program here was refused for its turn (`noteCliRunRefused`). */
export function cliRunWasRefused(runId: string | undefined): boolean {
  const id = runId?.trim();
  return id ? refusedRuns.has(id) : false;
}
