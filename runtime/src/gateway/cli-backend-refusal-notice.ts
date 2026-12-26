import {
  cliBackendPayer,
  type CliBackendRefusal,
  setCliBackendRefusalListener,
} from "../agents/model-fallback-cli-pools.js";
import { playerOneStatePath } from "../canon/paths.js";
import { notifyOperator } from "../channels/operator/registry.js";
import { createAsyncLock, readJsonFile, writeJsonAtomic } from "../infra/json-files.js";

/**
 * A heartbeat, a scheduled job or a message from outside can ask for a command-line model Arc refuses
 * (`agents/model-fallback-cli-pools.ts`), with nobody there to read why. The operator gets one Inbox notice for it, at
 * most once a day for each model, also across a restart.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export type CliBackendRefusalNoticeDeps = {
  now: () => number;
  /** When each model was last told, by its name in the notice. */
  readTold: () => Promise<Record<string, number>>;
  writeTold: (told: Record<string, number>) => Promise<void>;
  notify: (message: string) => Promise<unknown>;
};

function parseTold(value: unknown): Record<string, number> {
  const told = value && typeof value === "object" ? (value as { told?: unknown }).told : undefined;
  return told && typeof told === "object"
    ? Object.fromEntries(
        Object.entries(told).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
      )
    : {};
}

function productionDeps(): CliBackendRefusalNoticeDeps {
  const file = playerOneStatePath("cli-backend-refusals.json");
  return {
    now: () => Date.now(),
    readTold: async () => parseTold(await readJsonFile<unknown>(file)),
    writeTold: (told) => writeJsonAtomic(file, { version: 1, told }, { trailingNewline: true }),
    notify: (message) => notifyOperator({ message, source: { kind: "agent", agentId: "system" }, urgency: "normal" }),
  };
}

/** Pure. The notice: the model, the agent, who would have paid and what to change. */
export function cliBackendRefusalNotice(refusal: CliBackendRefusal): string {
  const agent = refusal.agentId ? `Agent ${refusal.agentId}` : "An agent";
  const model = refusal.model ? `${refusal.backend}/${refusal.model}` : `a ${refusal.backend} model`;
  return (
    `${agent} was asked to run ${model} in a turn nobody was watching, or in one from outside. Arc didn't run it: ` +
    `${cliBackendPayer(refusal.backend)} would have paid for it, not an account of the account pool. Pick a model on ` +
    `one of the pool's accounts where this one is set: for heartbeats, the scheduled job, the channel or the app that asked.`
  );
}

export function installCliBackendRefusalNotices(deps: CliBackendRefusalNoticeDeps = productionDeps()): void {
  const withLock = createAsyncLock();
  setCliBackendRefusalListener((refusal) =>
    withLock(async () => {
      const now = deps.now();
      const key = `${refusal.backend}/${refusal.model ?? ""}`;
      const told = Object.fromEntries(Object.entries(await deps.readTold()).filter(([, at]) => now - at < DAY_MS));
      if (told[key] !== undefined) {
        return;
      }
      await deps.notify(cliBackendRefusalNotice(refusal));
      await deps.writeTold({ ...told, [key]: now });
    }),
  );
}
