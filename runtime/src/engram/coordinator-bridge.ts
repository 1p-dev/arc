import {
  applySettingsToRow,
  getMemorySystem,
  readSettings,
  writeSettings,
  type MemorySystemSettings,
} from "../knowledge/memory-systems.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  type EngramMemoryCoordinatorState,
  type EngramMemoryDeletion,
  type EngramMemorySettings,
  type EngramSleepTriggerResult,
} from "./types.js";

type EngramCoordinatorClient = Pick<
  PluginRuntime["engram"],
  "getMemoryStates" | "triggerSleep" | "updateMemorySettings" | "deleteMemory"
>;

/**
 * The bound coordinator client, held on the process rather than in module scope.
 *
 * The two ends are in different module graphs and always were: the plugin's
 * boot binds the client (through `createEngramCoordinatorClientService`), while
 * the readers below are called from Memory Space tools and RPCs that the
 * runtime now owns. A module-scoped variable would mean the runtime's copy is
 * never bound at all, and every Memory Space call would fail with
 * `engram_coordinator_client_unavailable` -- which is a loud failure rather
 * than a silent one, but a total one.
 *
 * A box rather than the client itself, because the binding is replaced and
 * cleared over a runtime's life and both graphs have to see the same current
 * value, not the same first value.
 */
const binding = resolveGlobalSingleton<{ client: EngramCoordinatorClient | null }>(
  Symbol.for("player-one.engram.coordinator-client"),
  () => ({ client: null }),
);

/** Bind the exact-loader-authorised runtime compatibility client. */
export function configureEngramCoordinatorClient(client: EngramCoordinatorClient): () => void {
  binding.client = client;
  return () => {
    // Identity-guarded: a disposer that fires after a replacement took over
    // must not unbind the live client. Restart orderings really do that.
    if (binding.client === client) {
      binding.client = null;
    }
  };
}

/** Compatibility-only lifecycle for the established Memory Space RPC/tools. */
export function createEngramCoordinatorClientService(api: { runtime: { engram: EngramCoordinatorClient } }) {
  let release: (() => void) | undefined;
  return {
    id: "memory-space-coordinator-client",
    start() {
      release = configureEngramCoordinatorClient(api.runtime.engram);
    },
    stop() {
      release?.();
      release = undefined;
    },
  };
}

function requireCoordinatorClient(): EngramCoordinatorClient {
  if (!binding.client) {
    throw new Error("engram_coordinator_client_unavailable");
  }
  return binding.client;
}

function requireMemorySystem(slug: string) {
  const row = getMemorySystem(slug);
  if (!row) {
    throw new Error(`memory system not found: ${slug}`);
  }
  return row;
}

export type CoordinatedMemoryState = {
  settings: MemorySystemSettings;
  coordinator: EngramMemorySettings;
  queue: EngramMemoryCoordinatorState["queue"];
};

const COORDINATOR_STATE_BATCH_SIZE = 200;

async function readCoordinatorStates(slugs: readonly string[]): Promise<Map<string, EngramMemoryCoordinatorState>> {
  const normalized = [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))];
  const batches: string[][] = [];
  for (let offset = 0; offset < normalized.length; offset += COORDINATOR_STATE_BATCH_SIZE) {
    batches.push(normalized.slice(offset, offset + COORDINATOR_STATE_BATCH_SIZE));
  }
  const states = (await Promise.all(batches.map((batch) => requireCoordinatorClient().getMemoryStates(batch)))).flat();
  return new Map(states.map((state) => [state.settings.slug, state]));
}

export async function readCoordinatedMemoryStates(
  slugs: readonly string[],
): Promise<Map<string, CoordinatedMemoryState>> {
  const coordinatorBySlug = await readCoordinatorStates(slugs);
  const result = new Map<string, CoordinatedMemoryState>();
  for (const slug of new Set(slugs.map((value) => value.trim()).filter(Boolean))) {
    const row = requireMemorySystem(slug);
    const coordinated = coordinatorBySlug.get(row.slug);
    if (!coordinated) {
      throw new Error(`engram memory settings not found: ${row.slug}`);
    }
    const local = readSettings(row.system_root);
    result.set(row.slug, {
      settings: {
        ...local,
        sleep: {
          enabled: coordinated.settings.sleepEnabled,
          threshold_files: coordinated.settings.thresholdFiles,
          threshold_minutes: coordinated.settings.thresholdMinutes,
        },
      },
      coordinator: coordinated.settings,
      queue: coordinated.queue,
    });
  }
  return result;
}

export async function readCoordinatedMemoryState(slug: string): Promise<CoordinatedMemoryState> {
  const normalized = requireMemorySystem(slug).slug;
  return (await readCoordinatedMemoryStates([normalized])).get(normalized)!;
}

export async function readCoordinatedMemorySettings(slug: string): Promise<MemorySystemSettings> {
  return (await readCoordinatedMemoryState(slug)).settings;
}

export async function writeCoordinatedMemorySettings(
  slug: string,
  requested: MemorySystemSettings,
): Promise<MemorySystemSettings> {
  const row = requireMemorySystem(slug);
  const current = readSettings(row.system_root);
  await readCoordinatorStates([row.slug]);

  // Non-sleep settings still belong to the Memory Space contract. Persist
  // them first without changing the legacy sleep mirror if the coordinator
  // update fails.
  const local: MemorySystemSettings = {
    ...requested,
    sleep: current.sleep,
    // Retained only so old settings round-trip safely. No current management
    // surface may change or revive the superseded writer-skill path.
    memory_write_skill: current.memory_write_skill,
    zones: requested.zones ?? current.zones,
    space_kind: current.space_kind,
    owner_agent_id: current.owner_agent_id,
  };
  writeSettings(row.system_root, local);

  const coordinated = await requireCoordinatorClient().updateMemorySettings(slug, {
    sleepEnabled: requested.sleep.enabled,
    thresholdFiles: requested.sleep.threshold_files,
    thresholdMinutes: requested.sleep.threshold_minutes,
  });
  const settings: MemorySystemSettings = {
    ...local,
    sleep: {
      enabled: coordinated.sleepEnabled,
      threshold_files: coordinated.thresholdFiles,
      threshold_minutes: coordinated.thresholdMinutes,
    },
  };
  writeSettings(row.system_root, settings);
  applySettingsToRow(slug);
  return settings;
}

export async function triggerCoordinatedSleep(slug: string): Promise<EngramSleepTriggerResult> {
  requireMemorySystem(slug);
  return await requireCoordinatorClient().triggerSleep({ slug });
}

/**
 * Remove a Memory Space from the runtime coordinator as part of deleting it.
 *
 * This replaces an earlier `disableCoordinatedSleepForDeletion`, which only set
 * `sleepEnabled: false` and left the row in place. That was a half-measure in
 * two ways: the row still outlived the Space forever, and only the
 * `memory_systems.delete` RPC ever called it -- the `memory_system_delete` tool
 * did not, so a Space deleted by an agent left a coordinator row that was still
 * marked enabled (agency-agent#643).
 *
 * Call this BEFORE unregistering the Space, while the registry row still
 * resolves, and AFTER any filesystem work: the coordinator delete and the
 * unregister then sit next to each other with the smallest possible window
 * between them.
 */
export async function deleteCoordinatedMemory(slug: string): Promise<EngramMemoryDeletion> {
  const row = requireMemorySystem(slug);
  return await requireCoordinatorClient().deleteMemory(row.slug);
}
