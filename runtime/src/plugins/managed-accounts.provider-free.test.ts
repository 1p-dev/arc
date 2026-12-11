import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Managed accounts (D-1207, two Player One extensions): a provider whose accounts only its own check writes (its
// manifest's `providerAccounts.managed`, Player One Trial today) is refused by every hand-made writer through
// `isManagedAccountsProvider` / `managedAccountsConnectionProblem`. That shared code names no provider (Frank, 27 Nov
// 2026: providers are extensions that can be swapped); the ids live in canon (`canon/player-one-plans.ts`).

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const SHARED_FILES = [
  "runtime/src/plugins/providers.ts",
  "runtime/src/agents/providers/connect-checks.ts",
  "runtime/src/gateway/server-methods/providers-retarget.ts",
  "runtime/src/plugins/provider-auth-storage.ts",
  "runtime/src/commands/models/auth.ts",
  "runtime/src/commands/onboard-custom.ts",
];

const PLAYER_ONE_IDS = /player-one-trial|player-one-provider/i;

describe("the managed-accounts refusals name no Player One provider", () => {
  it.each(SHARED_FILES)("%s", (file) => {
    const text = fs.readFileSync(path.join(REPO, file), "utf8");
    const named = text
      .split("\n")
      .flatMap((line, index) => (PLAYER_ONE_IDS.test(line) ? [`${index + 1}: ${line}`] : []));
    expect(named).toEqual([]);
  });

  it("the shared check is still there to scan", () => {
    const providers = fs.readFileSync(path.join(REPO, "runtime/src/plugins/providers.ts"), "utf8");
    expect(providers).toMatch(/export function isManagedAccountsProvider\(/);
    const checks = fs.readFileSync(path.join(REPO, "runtime/src/agents/providers/connect-checks.ts"), "utf8");
    expect(checks).toMatch(/managedAccountsConnectionProblem/);
  });
});
