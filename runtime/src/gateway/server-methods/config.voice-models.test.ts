/**
 * A config write that picks a live transcription model that does not stream,
 * under agents.defaults.voiceModels.realtimeTranscription, is refused: a live
 * call could not listen with it. The check is at write time, never in the
 * schema, so a catalogue change never fails a config load, and a pick already
 * saved never blocks another write. On the fixture catalogue's voice provider.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFixtureCatalogue } from "../../../test/helpers/models.js";
import { withEnvAsync } from "../../test-utils/env.js";

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentWorkspaceDir: () => "/tmp/workspace",
  resolveDefaultAgentId: () => "main",
}));
vi.mock("../../agents/reserved-agent-policy.js", () => ({ changesReservedEngramAgent: () => false }));
vi.mock("../../channels/plugins/index.js", () => ({ listChannelPlugins: () => [] }));
vi.mock("../../plugins/loader.js", () => ({ loadPlayerOnePlugins: () => ({ plugins: [] }) }));
vi.mock("../../infra/restart.js", () => ({ scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false })) }));

import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { configHandlers } from "./config.js";

const VOICE = "player-one-fixture-am";

type Captured = { ok: boolean; error?: { message?: string } };

async function write(method: "config.set" | "config.patch", raw: Record<string, unknown>): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  let captured: Captured | undefined;
  await configHandlers[method]({
    req: { type: "req", id: crypto.randomUUID(), method },
    params: { raw: JSON.stringify(raw), baseHash: hash, acknowledged_skills_loaded: true },
    client: null,
    isWebchatConnect: () => false,
    respond: (ok: boolean, _payload?: unknown, error?: unknown) => {
      captured = { ok, error: error as Captured["error"] };
    },
    context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
  });
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return captured;
}

function liveTranscription(id: string) {
  return { agents: { defaults: { voiceModels: { realtimeTranscription: { [VOICE]: id } } } } };
}

let root: string;
let configPath: string;
let restoreCatalogue: (() => void) | undefined;

async function withConfig(initial: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  await fs.writeFile(configPath, `${JSON.stringify(initial)}\n`, "utf-8");
  await withEnvAsync(
    {
      PLAYER_ONE_AGENT_FILES: "0",
      PLAYER_ONE_CONFIG_PATH: configPath,
      PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
      PLAYER_ONE_STATE_DIR: root,
      PLAYER_ONE_TEST_FAST: "1",
    },
    async () => {
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      clearConfigSnapshotCache();
      try {
        await run();
      } finally {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
        clearConfigSnapshotCache();
      }
    },
  );
}

async function saved(): Promise<unknown> {
  const parsed = JSON.parse(await fs.readFile(configPath, "utf-8")) as {
    agents?: { defaults?: { voiceModels?: { realtimeTranscription?: Record<string, string> } } };
  };
  return parsed.agents?.defaults?.voiceModels?.realtimeTranscription?.[VOICE];
}

beforeEach(async () => {
  restoreCatalogue = installFixtureCatalogue();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-models-config-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  restoreCatalogue?.();
  await fs.rm(root, { recursive: true, force: true });
});

describe("config writes of agents.defaults.voiceModels", () => {
  it("refuses a live transcription pick that does not stream, naming the setting, and writes nothing", async () => {
    await withConfig({}, async () => {
      for (const method of ["config.patch", "config.set"] as const) {
        const result = await write(method, liveTranscription("am-transcribe-file"));
        expect(result.ok, method).toBe(false);
        expect(result.error?.message, method).toContain(`agents.defaults.voiceModels.realtimeTranscription.${VOICE}`);
      }
      expect(await saved()).toBeUndefined();
    });
  });

  it("accepts one that streams, and a superseded one whose successor streams", async () => {
    await withConfig({}, async () => {
      expect(await write("config.patch", liveTranscription("am-transcribe-stream"))).toMatchObject({ ok: true });
      expect(await saved()).toBe("am-transcribe-stream");
      expect(await write("config.patch", liveTranscription("am-transcribe-stream-old"))).toMatchObject({ ok: true });
      expect(await saved()).toBe("am-transcribe-stream-old");
    });
  });

  it("never lets a pick already saved block an unrelated write", async () => {
    await withConfig(liveTranscription("am-transcribe-file"), async () => {
      expect(await write("config.patch", { logging: { level: "debug" } })).toMatchObject({ ok: true });
    });
  });
});
