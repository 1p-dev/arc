import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  CUSTOM_PROXY_MODELS_CONFIG,
  installModelsConfigTestHooks,
  withModelsTempHome,
} from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson, resetModelsJsonReadyCacheForTest } from "./models-config.js";
import { readGeneratedModelsJson } from "./models-config.test-utils.js";

installModelsConfigTestHooks();

const NAME_A = "Proxy A";
const NAME_B = "Proxy B with longer name";

/** The shared fixture with the first custom-proxy model renamed. */
function proxyConfigNamed(name: string): PlayerOneConfig {
  const config = structuredClone(CUSTOM_PROXY_MODELS_CONFIG);
  const model = config.models?.providers?.["custom-proxy"]?.models?.[0];
  if (!model) {
    throw new Error("custom-proxy fixture missing expected model entries");
  }
  model.name = name;
  return config;
}

async function readPersistedProxyName(): Promise<string | undefined> {
  const parsed = await readGeneratedModelsJson<{
    providers: { "custom-proxy"?: { models?: Array<{ name?: string }> } };
  }>();
  return parsed.providers["custom-proxy"]?.models?.[0]?.name;
}

describe("models-config write serialization", () => {
  // The lock guarantees mutual exclusion and an atomic replace. It does NOT
  // guarantee that two calls issued in the same tick write in call order: each
  // one stats auth-profiles.json and models.json before joining the queue, so
  // the queue is entered in libuv completion order. Asserting a winner here is
  // asserting a coin toss -- it is what made this file flaky under load (#670).
  it("never overlaps two concurrent models.json writes, and replaces the file atomically", async () => {
    await withModelsTempHome(async () => {
      const first = proxyConfigNamed(NAME_A);
      const second = proxyConfigNamed(NAME_B);

      const originalWriteFile = fs.writeFile.bind(fs);
      const writtenPaths: string[] = [];
      let inFlightWrites = 0;
      let maxInFlightWrites = 0;
      const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
        inFlightWrites += 1;
        if (inFlightWrites > maxInFlightWrites) {
          maxInFlightWrites = inFlightWrites;
        }
        writtenPaths.push(textFromUnknown(args[0]));
        await new Promise((resolve) => setTimeout(resolve, 20));
        try {
          return await originalWriteFile(...args);
        } finally {
          inFlightWrites -= 1;
        }
      });

      try {
        await Promise.all([ensurePlayerOneModelsJson(first), ensurePlayerOneModelsJson(second)]);
      } finally {
        writeSpy.mockRestore();
      }

      expect(maxInFlightWrites).toBe(1);
      expect(writtenPaths.length).toBeGreaterThan(0);
      // models.json itself is never written in place; it is only ever the
      // target of a rename, which is what makes a torn read impossible.
      expect(writtenPaths.filter((written) => !written.endsWith(".tmp"))).toEqual([]);

      // One writer's document survives whole. Which one is not defined, so
      // prove completeness instead of picking a winner: re-running the winning
      // config plans a no-op only if the file is byte-identical to what that
      // config renders on its own.
      const persistedName = await readPersistedProxyName();
      expect([NAME_A, NAME_B]).toContain(persistedName);

      resetModelsJsonReadyCacheForTest();
      const replay = await ensurePlayerOneModelsJson(proxyConfigNamed(persistedName ?? ""));
      expect(replay.wrote).toBe(false);
      expect(await readPersistedProxyName()).toBe(persistedName);
    });
  });

  it("lets the later of two ordered writes win", async () => {
    await withModelsTempHome(async () => {
      await ensurePlayerOneModelsJson(proxyConfigNamed(NAME_A));
      expect(await readPersistedProxyName()).toBe(NAME_A);

      await ensurePlayerOneModelsJson(proxyConfigNamed(NAME_B));
      expect(await readPersistedProxyName()).toBe(NAME_B);
    });
  });
});
