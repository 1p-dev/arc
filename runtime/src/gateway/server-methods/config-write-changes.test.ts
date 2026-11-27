/**
 * `config.patch` and `config.apply` answer with what they changed, redacted, and the file's new hash, so an agent's
 * tool never has to carry the whole config back to its chat (Frank, 25 Nov 2026: ~115k tokens of it in one result).
 * A changed secret is named and never shown; one agent's edit reads as that agent's paths, not the whole roster.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentWorkspaceDir: () => "/tmp/workspace",
  resolveDefaultAgentId: () => "main",
}));
vi.mock("../../agents/reserved-agent-policy.js", () => ({ changesReservedEngramAgent: () => false }));
vi.mock("../../channels/plugins/index.js", () => ({ listChannelPlugins: () => [] }));
vi.mock("../../plugins/loader.js", () => ({ loadPlayerOnePlugins: () => ({ plugins: [] }) }));
vi.mock("../../infra/restart.js", () => ({
  scheduleGatewaySigusr1Restart: vi.fn(() => ({ ok: true, delayMs: 2000, coalesced: false })),
}));

import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { REDACTED_SENTINEL } from "../../config/redact-snapshot.js";
import { describeConfigWrite } from "./config-write-changes.js";
import { configHandlers } from "./config.js";

const SECRET_BEFORE = "old-gateway-token-value-0000";
const SECRET_AFTER = "new-gateway-token-value-1111";

type Answer = { ok: boolean; payload?: Record<string, unknown>; error?: { message?: string } };

async function write(method: "config.patch" | "config.apply", raw: Record<string, unknown>): Promise<Answer> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  let answer: Answer | undefined;
  await configHandlers[method]({
    req: { type: "req", id: crypto.randomUUID(), method },
    params: { raw: JSON.stringify(raw), baseHash: hash, acknowledged_skills_loaded: true },
    client: null,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      answer = { ok, payload: payload as Answer["payload"], error: error as Answer["error"] };
    },
    context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
  });
  if (!answer) {
    throw new Error(`${method} did not respond`);
  }
  return answer;
}

let root: string;
let configPath: string;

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

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "config-write-changes-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("what a config write answers with", () => {
  it("config.patch names each changed path with its before and after, and the hash the file has now", async () => {
    await withConfig({ logging: { level: "info" } }, async () => {
      const answer = await write("config.patch", { logging: { level: "debug" } });
      expect(answer.ok).toBe(true);
      expect(answer.payload?.changes).toEqual([
        { path: "logging.level", kind: "changed", before: "info", after: "debug" },
      ]);
      expect(answer.payload?.changeCount).toBe(1);
      expect(answer.payload?.hash).toBe(resolveConfigSnapshotHash(await readConfigFileSnapshot()));
    });
  });

  it("names a changed secret but never shows it, before or after", async () => {
    await withConfig({ gateway: { auth: { token: SECRET_BEFORE } } }, async () => {
      for (const method of ["config.patch", "config.apply"] as const) {
        const next = method === "config.patch" ? SECRET_AFTER : `${SECRET_AFTER}-apply`;
        const answer = await write(method, { gateway: { auth: { token: next } } });
        expect(answer.ok, method).toBe(true);
        const { config: _config, ...rest } = answer.payload ?? {};
        const shown = JSON.stringify(rest);
        expect(shown, method).not.toContain(SECRET_BEFORE);
        expect(shown, method).not.toContain(SECRET_AFTER);
        expect(answer.payload?.changes, method).toContainEqual({
          path: "gateway.auth.token",
          kind: "changed",
          before: REDACTED_SENTINEL,
          after: REDACTED_SENTINEL,
        });
      }
    });
  });

  it("a patch that changes nothing answers with no changes and the unchanged hash", async () => {
    await withConfig({ logging: { level: "info" } }, async () => {
      const before = resolveConfigSnapshotHash(await readConfigFileSnapshot());
      const answer = await write("config.patch", { logging: { level: "info" } });
      expect(answer.payload).toMatchObject({ changes: [], changeCount: 0, hash: before });
    });
  });
});

describe("describeConfigWrite", () => {
  it("reads one agent's edit as that agent's paths, not the whole roster, and leaves out the write stamp", () => {
    const roster = (model: string) => [
      { id: "main", model: "a" },
      { id: "helper", model },
    ];
    const result = describeConfigWrite({
      before: { meta: { lastTouchedAt: "1" }, agents: { list: roster("old") } },
      after: { meta: { lastTouchedAt: "2" }, agents: { list: roster("new") } },
      changedPaths: ["agents.list"],
    });
    expect(result).toEqual({
      changes: [{ path: "agents.list.helper.model", kind: "changed", before: "old", after: "new" }],
      changeCount: 1,
      truncated: false,
    });
  });

  it("names a path the redacted diff cannot show, both sides redacted", () => {
    const result = describeConfigWrite({
      before: { a: 1 },
      after: { a: 1 },
      changedPaths: ["models.providers.x.apiKey"],
    });
    expect(result.changes).toEqual([
      { path: "models.providers.x.apiKey", kind: "changed", before: REDACTED_SENTINEL, after: REDACTED_SENTINEL },
    ]);
  });
});
