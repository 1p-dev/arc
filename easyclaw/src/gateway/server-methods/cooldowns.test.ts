import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeCooldownStore,
  getActiveCooldown,
  setCooldown,
  setCooldownDbPathForTests,
} from "../../agents/cooldown/store.js";
import { cooldownsHandlers } from "./cooldowns.js";

const NOW = Date.now() + 1_000_000; // safely in the future so rows stay active

type Result = { ok: boolean; payload?: unknown; error?: unknown };

async function invoke(
  method: "cooldowns.list" | "cooldowns.clear",
  params: Record<string, unknown>,
): Promise<Result> {
  let result: Result | null = null;
  const respond = (ok: boolean, payload?: unknown, error?: unknown) => {
    result = { ok, payload, error };
  };
  const handler = cooldownsHandlers[method];
  await handler({ params, respond } as unknown as Parameters<typeof handler>[0]);
  if (!result) throw new Error("handler did not respond");
  return result;
}

describe("cooldowns RPC handlers", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cooldowns-rpc-"));
    setCooldownDbPathForTests(path.join(root, "cooldowns.db"));
  });

  afterEach(() => {
    closeCooldownStore();
    setCooldownDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("cooldowns.list returns the active cooldowns", async () => {
    setCooldown("anthropic", { until: NOW, reason: "weekly-limit", scope: "Week" }, Date.now());
    const res = await invoke("cooldowns.list", {});
    expect(res.ok).toBe(true);
    expect((res.payload as { cooldowns: Array<{ providerId: string }> }).cooldowns).toEqual([
      expect.objectContaining({ providerId: "anthropic", reason: "weekly-limit" }),
    ]);
  });

  it("cooldowns.clear lifts a provider's cooldown", async () => {
    setCooldown("anthropic", { until: NOW, reason: "weekly-limit", scope: "Week" }, Date.now());
    const res = await invoke("cooldowns.clear", { provider: "anthropic" });
    expect(res.ok).toBe(true);
    expect(getActiveCooldown("anthropic", Date.now())).toBeNull();
  });

  it("cooldowns.clear rejects a missing provider id", async () => {
    const res = await invoke("cooldowns.clear", {});
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });
});
