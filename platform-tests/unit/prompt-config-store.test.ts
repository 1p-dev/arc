import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEPRECATED_FORCE_LOADED_SKILLS,
  DEPRECATED_FORCE_LOADED_TOOLS,
  DEPRECATED_HINTED_SKILLS,
  RETIRED_HINTED_SKILLS,
  clearPromptConfigCache,
  coerceToCustomMode,
  getDefaultConfig,
  getEnabledCustomFiles,
  getPromptConfigCached,
  invalidatePromptConfigCache,
  isBootstrapFileEnabled,
  readPromptConfig,
  reconcilePromptConfigsAtBoot,
  shouldSuppressBasePrompt,
  getCustomBasePrompt,
  stripDeprecatedForceLoadedFromConfig,
  stripDeprecatedForceLoadedToolsFromConfig,
  stripDeprecatedHintedFromConfig,
  writePromptConfig,
  writePromptConfigIfMissing,
  type PromptConfig,
} from "../../runtime/src/agents/prompt-config/config.js";

/**
 * CHUNK 13 PIN -- the prompt-config STORE half: the on-disk file, the boot
 * migrations that rewrite it, and the 5s read cache.
 *
 * `prompt-config.json` is the per-agent, operator-facing record of what goes
 * into a prompt, so its bytes are a contract in both directions: the UI reads
 * it back and the boot sweep rewrites it. The strip migrations are the only
 * code in the tree that DELETES from an operator's file, and each is documented
 * as idempotent -- run on every boot, a no-op once nothing matches. That claim
 * is asserted here rather than assumed, because a strip that rewrites on every
 * boot is the disk-side twin of the config rewrite verify-09 caught.
 *
 * The cache is module-scoped state. It is pinned for TTL and invalidation now
 * so the move behind a seam -- where the plugin loader builds a second module
 * graph and a module-scoped Map becomes two Maps -- has something to fail
 * against.
 */

let workspace: string;

const CUSTOM_FILE_CONFIG: PromptConfig = {
  ...getDefaultConfig("worker"),
  bootstrap: {
    standard: {},
    custom: [
      { path: "on.md", enabled: true },
      { path: "off.md", enabled: false },
    ],
  },
};

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lane13-promptcfg-"));
  clearPromptConfigCache();
});

afterEach(() => {
  clearPromptConfigCache();
  vi.useRealTimers();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function fileBytes(): string {
  return fs.readFileSync(path.join(workspace, "prompt-config.json"), "utf-8");
}

function writeRaw(value: unknown): void {
  fs.writeFileSync(
    path.join(workspace, "prompt-config.json"),
    `${JSON.stringify(value, null, 2)}\n`,
    "utf-8",
  );
}

describe("readPromptConfig / writePromptConfig", () => {
  it("round-trips a config as pretty JSON with a trailing newline", async () => {
    const config = getDefaultConfig("worker");
    await writePromptConfig(workspace, config);
    expect(fileBytes()).toBe(`${JSON.stringify(config, null, 2)}\n`);
    expect(await readPromptConfig(workspace)).toEqual(config);
  });

  it("returns null for a missing, unparseable or unversioned file", async () => {
    expect(await readPromptConfig(workspace)).toBeNull();
    fs.writeFileSync(path.join(workspace, "prompt-config.json"), "{not json", "utf-8");
    expect(await readPromptConfig(workspace)).toBeNull();
    writeRaw({ version: 99, mode: "custom" });
    expect(await readPromptConfig(workspace)).toBeNull();
  });

  it("migrates a v1 file to v2 on read, adding an empty skills section", async () => {
    const v1 = { ...getDefaultConfig("worker"), version: 1 } as Record<string, unknown>;
    delete v1.skills;
    writeRaw(v1);
    const read = await readPromptConfig(workspace);
    expect(read?.version).toBe(2);
    expect(read?.skills).toEqual({ forceLoaded: [], hinted: [] });
    // Read-only: migration does not touch the file until something writes.
    expect(JSON.parse(fileBytes()).version).toBe(1);
  });

  it("writePromptConfigIfMissing writes once and then refuses", async () => {
    const first = getDefaultConfig("worker");
    expect(await writePromptConfigIfMissing(workspace, first)).toBe(true);
    const bytes = fileBytes();
    expect(await writePromptConfigIfMissing(workspace, getDefaultConfig("coordinator"))).toBe(false);
    expect(fileBytes()).toBe(bytes);
  });
});

describe("coerceToCustomMode and the boot's prompt-config pass", () => {
  it("reports changed only when it actually moved the mode", () => {
    const custom = getDefaultConfig("worker");
    expect(coerceToCustomMode(custom)).toEqual({ config: custom, changed: false });
    const coerced = coerceToCustomMode({ ...custom, basePrompt: { mode: "full" } });
    expect(coerced.changed).toBe(true);
    expect(coerced.config.basePrompt.mode).toBe("custom");
    expect(coerceToCustomMode(coerced.config).changed).toBe(false);
  });

  // `full` and `minimal` are no longer modes (agent profiles, phase 4), but
  // files an older build wrote still say them, and an older build creating a
  // sandboxed agent during a rollback writes `minimal` again. Each is read as
  // `custom`, which is what every read has made of it since the prompt builder
  // took over the whole prompt, so no agent's prompt moves.
  const STORED_MODES = ["full", "minimal", "custom", "none", "a-later-builds-mode", undefined];

  it("reads a stored full or minimal as custom, keeping any custom text, and leaves the file alone", async () => {
    for (const mode of ["full", "minimal"]) {
      writeRaw({ ...getDefaultConfig("worker"), basePrompt: { mode, customText: "Operator's own base." } });
      const bytes = fileBytes();

      const read = await readPromptConfig(workspace);

      expect(read?.basePrompt, mode).toEqual({ mode: "custom", customText: "Operator's own base." });
      expect(getCustomBasePrompt(read as PromptConfig), mode).toBe("Operator's own base.");
      expect(shouldSuppressBasePrompt(read as PromptConfig), mode).toBe(false);
      // The read is not a write: the boot's pass is what rewrites the file.
      expect(fileBytes(), mode).toBe(bytes);
    }
  });

  it("hands the prompt builder custom or none, whatever a file stores and whatever the agent's role", async () => {
    // The builder returns early on `none` and builds the whole prompt for
    // `custom`. This is why its two legacy branches could go: nothing a file
    // or a default can hold reaches it as a third mode.
    const handed = new Set<string>();
    for (const role of ["main", "coordinator", "worker", "engram", "passthrough", "sandbox"] as const) {
      for (const mode of STORED_MODES) {
        writeRaw({ ...getDefaultConfig("worker"), basePrompt: mode === undefined ? {} : { mode } });
        clearPromptConfigCache();
        const config = await getPromptConfigCached(workspace, role);
        expect(config.basePrompt.mode, `${role} / ${mode}`).toBe(mode === "none" ? "none" : "custom");
        handed.add(config.basePrompt.mode);
      }
      // No file at all: the role's default.
      fs.rmSync(path.join(workspace, "prompt-config.json"));
      clearPromptConfigCache();
      handed.add((await getPromptConfigCached(workspace, role)).basePrompt.mode);
    }
    expect([...handed].toSorted()).toEqual(["custom", "none"]);
  });

  it("seeds a sandboxed agent's file as custom, and reads an older build's minimal seed as the same config", async () => {
    const seeded = getDefaultConfig("sandbox");
    expect(seeded.basePrompt).toEqual({ mode: "custom" });
    // What an older build wrote for the same agent, byte for byte but the mode.
    writeRaw({ ...seeded, basePrompt: { mode: "minimal" } });
    expect(await readPromptConfig(workspace)).toEqual(seeded);
  });

  const coercedIds = async () =>
    (await reconcilePromptConfigsAtBoot([{ id: "ada", workspace, stripWorkerHints: true }]))
      .filter((outcome) => outcome.modeCoerced)
      .map((outcome) => outcome.id);

  it("rewrites only the workspaces that needed it, and is a no-op on a second run", async () => {
    const custom = getDefaultConfig("worker");
    writeRaw({ ...custom, basePrompt: { ...custom.basePrompt, mode: "full" } });
    expect(await coercedIds()).toEqual(["ada"]);
    const bytes = fileBytes();
    expect(await coercedIds()).toEqual([]);
    expect(fileBytes()).toBe(bytes);
  });

  it("skips a workspace with no config rather than seeding one", async () => {
    expect(await coercedIds()).toEqual([]);
    expect(fs.existsSync(path.join(workspace, "prompt-config.json"))).toBe(false);
  });
});

describe("the boot strip migrations are idempotent and surgical", () => {
  const deprecatedSkill = DEPRECATED_FORCE_LOADED_SKILLS[0]!;
  const retiredHint = RETIRED_HINTED_SKILLS[0]!;
  const workerOnlyHint = DEPRECATED_HINTED_SKILLS[0]!;
  const deprecatedTool = DEPRECATED_FORCE_LOADED_TOOLS[0]!;

  async function seed(skills: PromptConfig["skills"], tools?: PromptConfig["tools"]) {
    await writePromptConfig(workspace, {
      ...getDefaultConfig("worker"),
      skills,
      ...(tools ? { tools } : {}),
    });
  }

  it("strips a deprecated force-loaded skill once, keeping every other name", async () => {
    await seed({ forceLoaded: [deprecatedSkill, "keep-me"], hinted: [] });
    const first = await stripDeprecatedForceLoadedFromConfig(workspace);
    expect(first).toEqual({ changed: true, removed: [deprecatedSkill] });
    expect((await readPromptConfig(workspace))?.skills?.forceLoaded).toEqual(["keep-me"]);
    const bytes = fileBytes();
    expect(await stripDeprecatedForceLoadedFromConfig(workspace)).toEqual({
      changed: false,
      removed: [],
    });
    expect(fileBytes()).toBe(bytes);
  });

  it("strips retired hints for every role, and the worker-only tail only when asked", async () => {
    await seed({ forceLoaded: [], hinted: [retiredHint, workerOnlyHint, "keep-me"] });
    // A reserved role (main / coordinator / flowdown-compiler / passthrough)
    // passes includeWorkerOnly=false so it keeps COMMON_HINTS.
    expect(await stripDeprecatedHintedFromConfig(workspace, false)).toEqual({
      changed: true,
      removed: [retiredHint],
    });
    expect((await readPromptConfig(workspace))?.skills?.hinted).toEqual([workerOnlyHint, "keep-me"]);
    expect(await stripDeprecatedHintedFromConfig(workspace, true)).toEqual({
      changed: true,
      removed: [workerOnlyHint],
    });
    expect((await readPromptConfig(workspace))?.skills?.hinted).toEqual(["keep-me"]);
    const bytes = fileBytes();
    expect(await stripDeprecatedHintedFromConfig(workspace, true)).toEqual({
      changed: false,
      removed: [],
    });
    expect(fileBytes()).toBe(bytes);
  });

  it("strips a deprecated force-loaded tool once", async () => {
    await seed({ forceLoaded: [], hinted: [] }, { forceLoaded: [deprecatedTool, "read"], hinted: [] });
    expect(await stripDeprecatedForceLoadedToolsFromConfig(workspace)).toEqual({
      changed: true,
      removed: [deprecatedTool],
    });
    expect((await readPromptConfig(workspace))?.tools?.forceLoaded).toEqual(["read"]);
    const bytes = fileBytes();
    expect(await stripDeprecatedForceLoadedToolsFromConfig(workspace)).toEqual({
      changed: false,
      removed: [],
    });
    expect(fileBytes()).toBe(bytes);
  });

  it("writes nothing at all when there is no config on disk", async () => {
    expect(await stripDeprecatedForceLoadedFromConfig(workspace)).toEqual({
      changed: false,
      removed: [],
    });
    expect(await stripDeprecatedHintedFromConfig(workspace)).toEqual({
      changed: false,
      removed: [],
    });
    expect(await stripDeprecatedForceLoadedToolsFromConfig(workspace)).toEqual({
      changed: false,
      removed: [],
    });
    expect(fs.existsSync(path.join(workspace, "prompt-config.json"))).toBe(false);
  });

  it("CONTROL: the same workspace IS writable, so the no-op cases mean something", async () => {
    await seed({ forceLoaded: [deprecatedSkill], hinted: [] });
    expect((await stripDeprecatedForceLoadedFromConfig(workspace)).changed).toBe(true);
    expect(fs.existsSync(path.join(workspace, "prompt-config.json"))).toBe(true);
  });
});

describe("the 5s read cache", () => {
  it("serves the cached config until the TTL expires, then re-reads disk", async () => {
    vi.useFakeTimers();
    await writePromptConfig(workspace, {
      ...getDefaultConfig("worker"),
      skills: { forceLoaded: ["first"], hinted: [] },
    });
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["first"]);

    // Behind the cache's back, so only a real disk read can see it.
    writeRaw({ ...getDefaultConfig("worker"), skills: { forceLoaded: ["second"], hinted: [] } });
    vi.advanceTimersByTime(4_999);
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["first"]);
    vi.advanceTimersByTime(2);
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["second"]);
  });

  it("is invalidated by a write through writePromptConfig", async () => {
    await writePromptConfig(workspace, {
      ...getDefaultConfig("worker"),
      skills: { forceLoaded: ["first"], hinted: [] },
    });
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["first"]);
    await writePromptConfig(workspace, {
      ...getDefaultConfig("worker"),
      skills: { forceLoaded: ["second"], hinted: [] },
    });
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["second"]);
  });

  it("is invalidated explicitly, per workspace and wholesale", async () => {
    writeRaw({ ...getDefaultConfig("worker"), skills: { forceLoaded: ["first"], hinted: [] } });
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["first"]);
    writeRaw({ ...getDefaultConfig("worker"), skills: { forceLoaded: ["second"], hinted: [] } });
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["first"]);
    invalidatePromptConfigCache(workspace);
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["second"]);

    writeRaw({ ...getDefaultConfig("worker"), skills: { forceLoaded: ["third"], hinted: [] } });
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["second"]);
    clearPromptConfigCache();
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual(["third"]);
  });

  it("falls back to the role default when nothing is on disk, and caches THAT", async () => {
    expect(await getPromptConfigCached(workspace, "coordinator")).toEqual(
      getDefaultConfig("coordinator"),
    );
    // The default is cached, so a file appearing inside the TTL is not seen.
    writeRaw({ ...getDefaultConfig("worker"), skills: { forceLoaded: ["late"], hinted: [] } });
    expect((await getPromptConfigCached(workspace, "coordinator")).skills?.forceLoaded).toEqual(
      getDefaultConfig("coordinator").skills?.forceLoaded,
    );
  });
});

describe("bootstrap-file helpers used by the prompt builder", () => {
  it("cannot disable an always-loaded file", () => {
    const config = { ...getDefaultConfig("worker"), bootstrap: { standard: { "BOOTSTRAP.md": false, "ONBOARDING.md": false }, custom: [] } };
    expect(isBootstrapFileEnabled(config, "BOOTSTRAP.md")).toBe(true);
    expect(isBootstrapFileEnabled(config, "ONBOARDING.md")).toBe(true);
  });

  it("treats a default-off file as off until explicitly enabled", () => {
    const config = { ...getDefaultConfig("worker"), bootstrap: { standard: {}, custom: [] } };
    for (const name of ["SENTRY.md", "SOUL.md", "IDENTITY.md", "TOOLS.md"]) {
      expect(isBootstrapFileEnabled(config, name)).toBe(false);
    }
    const enabled = { ...config, bootstrap: { standard: { "SOUL.md": true }, custom: [] } };
    expect(isBootstrapFileEnabled(enabled, "SOUL.md")).toBe(true);
  });

  it("treats any other unlisted file as on unless explicitly false", () => {
    const config = { ...getDefaultConfig("worker"), bootstrap: { standard: { "OFF.md": false }, custom: [] } };
    expect(isBootstrapFileEnabled(config, "ANY.md")).toBe(true);
    expect(isBootstrapFileEnabled(config, "OFF.md")).toBe(false);
  });

  it("returns only enabled custom file paths, in order", () => {
    expect(getEnabledCustomFiles(CUSTOM_FILE_CONFIG)).toEqual(["on.md"]);
  });

  it("reads the base-prompt mode the builder branches on", () => {
    const none = { ...getDefaultConfig("worker"), basePrompt: { mode: "none" as const } };
    expect(shouldSuppressBasePrompt(none)).toBe(true);
    expect(getCustomBasePrompt(none)).toBeUndefined();
    const custom = {
      ...getDefaultConfig("worker"),
      basePrompt: { mode: "custom" as const, customText: "hello" },
    };
    expect(shouldSuppressBasePrompt(custom)).toBe(false);
    expect(getCustomBasePrompt(custom)).toBe("hello");
  });
});
