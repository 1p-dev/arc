import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Router discovery names no provider in its shared code (T-1207 step 4; Frank, 27 Nov 2026: providers are extensions
// that can be swapped). What a router does (maps its live list, lists per key, is read through its management API) comes
// from its manifest. Scoped to the discovery files and the mapping seam: other runtime files still name provider ids
// for their own reasons.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

const MAPPING_DIR = "runtime/src/agents/providers/router-model-map";

const FEATURE_FILES = [
  "runtime/src/agents/providers/discovery-cache.ts",
  "runtime/src/agents/providers/overlay.ts",
  "runtime/src/agents/providers/probe.ts",
  "runtime/src/agents/providers/router-discovery.ts",
  "runtime/src/agents/providers/router-discovery-bundled.ts",
  "runtime/src/agents/providers/router-account-lists.ts",
  "runtime/src/plugin-sdk/router-model-map.ts",
  ...fs
    .readdirSync(path.join(REPO, MAPPING_DIR))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => `${MAPPING_DIR}/${name}`),
];

const PROVIDER_ID_LITERAL = /["'`](?:cliproxy|player-one-provider|player-one-trial)["'`]/i;

describe("router discovery names no provider", () => {
  it("covers the mapping seam's modules", () => {
    expect(FEATURE_FILES.filter((file) => file.startsWith(MAPPING_DIR)).length).toBeGreaterThanOrEqual(5);
  });

  it.each(FEATURE_FILES)("%s", (file) => {
    const text = fs.readFileSync(path.join(REPO, file), "utf8");
    const named = text
      .split("\n")
      .flatMap((line, index) => (PROVIDER_ID_LITERAL.test(line) ? [`${index + 1}: ${line}`] : []));
    expect(named).toEqual([]);
  });
});
