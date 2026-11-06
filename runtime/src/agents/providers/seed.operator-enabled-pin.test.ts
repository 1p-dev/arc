import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { seedProvidersStore } from "./seed.js";
import {
  closeProvidersStore,
  getProvider,
  setProviderEnabled,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./store.js";

const cfgWith = (providers: Record<string, unknown>): PlayerOneConfig =>
  ({ models: { providers } }) as unknown as PlayerOneConfig;

// Write-path discrimination pin for the provider arm of the three-level
// disable family (canon availability, ruling 22; audit record in
// private-repo/1p/plans/single-source-of-truth/sections/01-the-canon.md): the enabled bit is operator
// intent, and no automatic path may flip it. The seeder is the one automatic
// writer that reaches upsertProvider, whose ON CONFLICT overwrites `enabled`
// wholesale -- soundness rests on the seeder's skip-existing guard, and this
// test is that guard's pin.
describe("provider seeding vs the operator's enabled bit", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-seed-pin-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("never re-enables a provider the operator turned off", () => {
    upsertProvider(
      {
        id: "vllm-local",
        type: "vllm",
        baseUrl: "http://127.0.0.1:8000",
        api: "openai-completions",
        enabled: true,
        discovery: false,
      },
      "operator",
    );
    setProviderEnabled("vllm-local", false, "operator");

    const result = seedProvidersStore(cfgWith({ "vllm-local": { baseUrl: "http://127.0.0.1:8000" } }));

    expect(result.skipped).toContain("vllm-local");
    expect(result.seeded).not.toContain("vllm-local");
    expect(getProvider("vllm-local")?.enabled).toBe(false);
  });
});
