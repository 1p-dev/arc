import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearConfigCache,
  clearConfigSnapshotCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshotRefreshHandler,
} from "../../runtime/src/config/io.js";
import { resetFileLockStateForTest } from "../../runtime/src/plugin-sdk/file-lock.js";

const interleave = vi.hoisted(() => ({
  configPath: "",
  actualMutateConfigFile: undefined as
    | undefined
    | typeof import("../../runtime/src/config/mutate.js").mutateConfigFile,
  onPackMutation: undefined as undefined | (() => void),
  onRawConfigWrite: undefined as undefined | (() => void),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    default: {
      ...actual,
      writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
        const result = await actual.writeFile(...args);
        if (path.resolve(String(args[0])) === path.resolve(interleave.configPath)) {
          interleave.onRawConfigWrite?.();
        }
        return result;
      },
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const result = await actual.writeFile(...args);
      if (path.resolve(String(args[0])) === path.resolve(interleave.configPath)) {
        interleave.onRawConfigWrite?.();
      }
      return result;
    },
  };
});

// Doubles follow the code: these modules moved into the runtime and import
// their dependencies directly, so a double on the seam is inert.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/config/mutate.js")>();
  interleave.actualMutateConfigFile = actual.mutateConfigFile;
  const mutateConfigFile: typeof actual.mutateConfigFile = async (mutator, options) => {
    interleave.onPackMutation?.();
    return await actual.mutateConfigFile(mutator, options);
  };
  return { ...actual, mutateConfigFile };
});

vi.mock("../../runtime/src/agents/tags/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tags/store.js")>()),
  setAgentTags: vi.fn(),
}));

import { applyPackToAgent } from "../../runtime/src/agents/forge/apply-pack.js";
import { findA2aSharedAvatar } from "../../runtime/src/a2a/profile/avatar-store.js";
import { readAgentCardName } from "../../runtime/src/flowdown/runtime/agent-card-names.js";
import { contactAvatarKey } from "../../runtime/src/flowdown/runtime/contact-avatar-key.js";
import { getContact } from "../../runtime/src/flowdown/runtime/contacts.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

/** A real 1x1 PNG, so the pack's picture decodes. */
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

let root: string;
let workspace: string;
const savedEnv: Record<string, string | undefined> = {};

function resetConfigRuntime(): void {
  setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-pack-config-transaction-"));
  workspace = path.join(root, "workspace");
  await fs.mkdir(workspace, { recursive: true });
  interleave.configPath = path.join(root, "1p.json");
  for (const key of ["PLAYER_ONE_AGENT_FILES", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_AGENT_FILES = "0";
  process.env.PLAYER_ONE_CONFIG_PATH = interleave.configPath;
  process.env.PLAYER_ONE_STATE_DIR = root;
  await fs.writeFile(
    interleave.configPath,
    `${JSON.stringify({
      agents: {
        list: [{ id: "work", identity: { avatar: "avatar.webp" }, workspace }],
      },
      env: { vars: { BASELINE: "present" } },
    })}\n`,
    "utf8",
  );
  resetConfigRuntime();
  interleave.onPackMutation = undefined;
  interleave.onRawConfigWrite = undefined;
  await import("../../runtime/src/config/mutate.js");
  // The pack's picture goes on the agent's contact card (2026-10-27).
  setOrchestrationDbPathForTests(":memory:");
});

afterEach(async () => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  interleave.onPackMutation = undefined;
  interleave.onRawConfigWrite = undefined;
  await resetFileLockStateForTest();
  resetConfigRuntime();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(root, { recursive: true, force: true });
});

describe("forge apply-pack config transaction", () => {
  // A pack's picture goes on the agent's contact card, re-encoded, so applying
  // it changes no config at all; a concurrent config write is untouched by it.
  it("puts a pack's PNG picture on the agent's card without touching the config", async () => {
    const actualMutateConfigFile = interleave.actualMutateConfigFile;
    if (!actualMutateConfigFile) throw new Error("real config mutator was not captured");
    const writerEntered = deferred();
    const releaseWriter = deferred();
    let packMutations = 0;
    interleave.onPackMutation = () => {
      packMutations += 1;
    };

    const concurrentWrite = actualMutateConfigFile(
      async (config) => {
        config.env ??= {};
        config.env.vars ??= {};
        config.env.vars.EXTERNAL_WINNER = "preserved";
        writerEntered.resolve();
        await releaseWriter.promise;
        return true;
      },
      { label: "forge-pack-concurrent-winner" },
    );
    await writerEntered.promise;

    const apply = applyPackToAgent({
      // Required since chunk 13 injected it: only the plugin can locate its
      // own bundled skill content, so the runtime takes the refresh as a
      // dependency. This suite installs no pack skills, so it is never called.
      refreshSkillIndex: async () => ({ count: 0 }),
      workspaceDir: workspace,
      newAgentId: "work",
      draft: {
        id: "work",
        name: "Work",
        description: "Transaction fixture",
        avatarDataUrl: `data:image/png;base64,${ONE_PIXEL_PNG}`,
      },
      logger: { info: vi.fn(), warn: vi.fn() },
    });

    releaseWriter.resolve();
    await Promise.all([concurrentWrite, apply]);

    const persisted = JSON.parse(await fs.readFile(interleave.configPath, "utf8")) as {
      agents?: { list?: Array<{ id?: string; identity?: { avatar?: string } }> };
      env?: { vars?: Record<string, string> };
    };
    expect(persisted.env?.vars?.EXTERNAL_WINNER).toBe("preserved");
    expect(packMutations).toBe(0);
    const card = getContact(readAgentCardName("work")?.contactId ?? "");
    expect(card?.avatarSource).toBe("platform");
    const saved = await fs.readFile(findA2aSharedAvatar(contactAvatarKey(card?.id ?? ""))?.filePath ?? "");
    // Kept as WebP whatever the pack shipped (`agents/avatar-sizes.ts`).
    expect(saved.toString("latin1", 0, 4)).toBe("RIFF");
    expect(saved.toString("latin1", 8, 12)).toBe("WEBP");
    expect(fsSync.existsSync(path.join(workspace, "avatar.webp"))).toBe(false);
    expect(fsSync.existsSync(path.join(workspace, "avatar.png"))).toBe(false);
  });
});

describe("forge apply-pack and the operator", () => {
  it("seeds no USER.md, even for a caller that still sends owner facts", async () => {
    // What an agent knows about the operator is on the operator's contact card,
    // given to every non-sandboxed agent in its prompt (ruling of 2026-09-23).
    // The field that used to carry owner facts into a new agent's USER.md is
    // gone; a caller still sending it is ignored.
    await applyPackToAgent({
      refreshSkillIndex: async () => ({ count: 0 }),
      workspaceDir: workspace,
      newAgentId: "work",
      draft: {
        id: "work",
        name: "Work",
        description: "Owner fixture",
        ownerProfile: { name: "Ada Example", timezone: "Europe/Malta" },
      } as never,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    expect(fsSync.existsSync(path.join(workspace, "USER.md"))).toBe(false);
    // The control: the pack's own layering did run.
    expect(fsSync.existsSync(path.join(workspace, "ROLE.md"))).toBe(true);
  });
});
