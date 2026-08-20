import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Canon fact 3 (routing-order readers): the model routing order lives in
// routing.db and is resolved by the router; `agents.defaults.model` is the
// LEGACY config field the one-shot migration converts and the router falls
// back to. The files below are the enumerated remnant population as of
// 2026-08-20 -- schema/docs surfaces, the migration itself, and the live
// readers the routing domain map carries as collapse candidates. This pin
// makes the population explicit: a NEW reader of the legacy field fails
// here and must either use the router or consciously join the list; a
// collapsed reader updates the list downward so the inventory stays honest.
const ALLOWED_READERS = [
  "src/agents/agent-scope.ts",
  "src/agents/defaults.ts",
  "src/agents/model-fallback.ts",
  "src/agents/pi-embedded-runner/model.ts",
  "src/agents/routing/migrate.ts",
  "src/agents/test-helpers/model-fallback-config-fixture.ts",
  "src/auto-reply/reply.directive.directive-behavior.e2e-harness.ts",
  "src/cli/models-cli.ts",
  "src/commands/auth-choice.model-check.ts",
  "src/config/legacy.rules.ts",
  "src/config/schema.base.generated.ts",
  "src/config/schema.help.ts",
  "src/config/schema.labels.ts",
  "src/config/types.model-routing.ts",
  "src/gateway/config-reload-plan.ts",
  "src/plugins/provider-model-defaults.ts",
  "src/plugins/provider-model-primary.ts",
  "src/security/audit-extra.sync.ts",
].sort();

const LEGACY_FIELD = /agents\.defaults\.model\b/;

function walkSourceFiles(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
}

describe("routing-order reader guard", () => {
  it("pins the exact population of legacy agents.defaults.model readers", () => {
    const srcRoot = fileURLToPath(new URL("..", import.meta.url));
    const files: string[] = [];
    walkSourceFiles(srcRoot, files);
    const readers = files
      .filter((file) => LEGACY_FIELD.test(fs.readFileSync(file, "utf8")))
      .map((file) => `src/${path.relative(srcRoot, file).replaceAll(path.sep, "/")}`)
      .sort();
    expect(readers).toEqual(ALLOWED_READERS);
  });
});
