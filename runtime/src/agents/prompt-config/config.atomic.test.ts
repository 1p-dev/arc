import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const renameHook = vi.hoisted(() => ({
  calls: [] as Array<[string, string]>,
  failNext: null as Error | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const rename = (async (...args: Parameters<typeof actual.rename>) => {
    renameHook.calls.push([String(args[0]), String(args[1])]);
    if (renameHook.failNext) {
      const err = renameHook.failNext;
      renameHook.failNext = null;
      throw err;
    }
    return await actual.rename(...args);
  }) as typeof actual.rename;
  return { ...actual, rename, default: { ...actual, rename } };
});

const { getDefaultConfig, PROMPT_CONFIG_FILENAME, readPromptConfig, writePromptConfig, writePromptConfigIfMissing } =
  await import("./config.js");

describe("prompt-config atomic writers", () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-config-atomic-"));
    renameHook.calls.length = 0;
    renameHook.failNext = null;
  });

  afterEach(() => {
    renameHook.failNext = null;
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("writePromptConfig replaces prompt-config.json atomically and preserves the old copy on rename failure", async () => {
    const initial = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, initial);
    expect(renameHook.calls).toHaveLength(1);
    expect(renameHook.calls[0]?.[0]).toMatch(/prompt-config\.json\.\d+\.[0-9a-f-]+\.tmp$/);
    expect(renameHook.calls[0]?.[1]).toBe(path.join(workspaceDir, PROMPT_CONFIG_FILENAME));

    const target = path.join(workspaceDir, PROMPT_CONFIG_FILENAME);
    const updated = { ...initial, customPrepend: "updated" };
    renameHook.failNext = new Error("rename boom");

    await expect(writePromptConfig(workspaceDir, updated)).rejects.toThrow("rename boom");
    expect(JSON.parse(fs.readFileSync(target, "utf-8"))).toEqual(initial);
    expect(fs.readdirSync(workspaceDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    await writePromptConfig(workspaceDir, updated);
    expect(await readPromptConfig(workspaceDir)).toMatchObject({ customPrepend: "updated" });
    expect(fs.readdirSync(workspaceDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("writePromptConfigIfMissing creates atomically once and never overwrites an existing file", async () => {
    const first = getDefaultConfig("passthrough");
    const second = getDefaultConfig("worker");

    expect(await writePromptConfigIfMissing(workspaceDir, first)).toBe(true);
    expect(await writePromptConfigIfMissing(workspaceDir, second)).toBe(false);

    const target = path.join(workspaceDir, PROMPT_CONFIG_FILENAME);
    expect(JSON.parse(fs.readFileSync(target, "utf-8"))).toEqual(first);
    expect(fs.readdirSync(workspaceDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
