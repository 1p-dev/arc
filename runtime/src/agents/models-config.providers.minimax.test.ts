// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { resolveImplicitProvidersForTest } from "./models-config.e2e-harness.js";

describe("minimax provider catalog", () => {
  it("advertises exactly the catalogue's rows for the api-key and oauth providers", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    await writeFile(
      join(agentDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "minimax:default": {
              type: "api_key",
              provider: "minimax",
              key: "sk-minimax-test", // pragma: allowlist secret
            },
            "minimax-portal:default": {
              type: "oauth",
              provider: "minimax-portal",
              access: "access-token",
              refresh: "refresh-token",
              expires: Date.now() + 60_000,
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const providers = await resolveImplicitProvidersForTest({ agentDir });
    // Each surface's models are its catalogue rows, so a model the catalogue
    // retired (the old Lightning id, the VL-01 routing label) is never listed.
    expect(providers?.minimax?.models?.map((model) => model.id)).toEqual(
      curatedRowsForProvider("minimax").map((row) => row.id),
    );
    expect(providers?.["minimax-portal"]?.models?.map((model) => model.id)).toEqual(
      curatedRowsForProvider("minimax-portal").map((row) => row.id),
    );
  });
});
