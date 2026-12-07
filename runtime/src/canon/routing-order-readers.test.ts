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
//
// Note for whoever fails this next: the field is `agents.defaults.model`, and
// the `\b` matters. `agents.defaults.modelS` is the model ALLOWLIST -- a
// different fact -- so `commands/models/aliases.ts` and
// `gateway/server-startup.ts` read that and are correctly absent here. A
// looser grep names them and they are not members.
const ALLOWED_READERS = [
  "src/agents/agent-scope.ts",
  "src/agents/pi-embedded-runner/model.ts",
  "src/agents/routing/migrate.ts",
  // --- Joined 2026-12-06 (Use in Arc, T-1206, section 05): the boot pass that removes `model@<account>` entries
  // naming a removed account from the legacy field (and each agent's `model`), through `mutateConfigFile`, as
  // cleanup-legacy-model-keys below shrinks it. A writer of the field, not a new reader of the order.
  "src/agents/routing/removed-account-agent-chains.ts",
  "src/agents/test-helpers/model-fallback-config-fixture.ts",
  "src/auto-reply/reply.directive.directive-behavior.e2e-harness.ts",
  // --- Joined 2026-09-24 when DEFAULT_MODEL went ({L2} C5): with no model
  // written in code, a test's model comes from the routing store, and these
  // two harnesses replay the boot migration of a test config's legacy field
  // into it, as the directive harness above does. `agents/defaults.ts` left
  // the list at the same time: it no longer names the field.
  "src/auto-reply/reply.test-harness.ts",
  "src/cron/isolated-agent.test-harness.ts",
  // --- Joined 2026-08-29 when plugin-migration chunk 11 moved these into the
  // runtime. Each is a deliberate reader of the LEGACY field, not a new one:
  //
  //   cleanup-legacy-model-keys -- the boot writer whose whole job is to DELETE
  //     `agents.defaults.model` once routing.db owns the order. It is the one
  //     member of this list that exists to shrink it.
  //   model-routing-check -- the boot scan that repairs stale and withdrawn
  //     model pins, and the legacy field is one of the slots it repairs while
  //     it still exists.
  //   provider-config-notices -- names the field in the reasoning for what gets
  //     NO operator notice (schema-accepted, unread, and removed by the cleanup
  //     above). A mention rather than a read, but the guard scans source text,
  //     and silencing it with a rephrase would hide a real mention.
  "src/catalog/cleanup-legacy-model-keys.ts",
  "src/catalog/model-routing-check.ts",
  "src/cli/models-cli.ts",
  "src/commands/auth-choice.model-check.ts",
  "src/config/legacy.rules.ts",
  "src/config/schema.base.generated.ts",
  "src/config/schema.help.ts",
  "src/config/schema.labels.ts",
  "src/config/types.model-routing.ts",
  "src/gateway/config-reload-plan.ts",
  "src/gateway/provider-config-notices.ts",
  "src/plugins/provider-model-defaults.ts",
  "src/plugins/provider-model-primary.ts",
  "src/security/audit-extra.sync.ts",
].toSorted();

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
      .toSorted();
    expect(readers).toEqual(ALLOWED_READERS);
  });
});
