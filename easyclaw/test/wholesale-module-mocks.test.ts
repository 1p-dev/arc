import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Stops the "shared worker invents failures" class from growing.
 *
 * A `vi.mock` factory with no `importOriginal` spread REPLACES the module: every
 * export it does not list becomes undefined. Under isolation that only affects
 * the file doing it, but the unit-fast lane runs `--isolate=false`, so the
 * replacement is visible to whichever sibling shares that fork -- usually in an
 * unrelated directory, usually as a load-time crash before its first assertion.
 * 9076ac323 measured the damage: 485 non-isolated failures against 209 isolated
 * on src/agents, 57% of them invented.
 *
 * This bit four suites in one sweep (2026-08-15). They reported "0 test" rather
 * than a failure, so they were invisible in the failing-file listing while
 * contributing nothing: 43 tests. Each had dropped an export a sibling needed --
 * loadConfig, listSubagentRunsForController, mutateSessionStoreEntry,
 * CRON_TASK_FAILURE_PREFIX.
 *
 * The guard is a BASELINE, not a ban. Converting the existing sites wholesale is
 * not safe or free: config/config.ts and config/sessions.ts are barrels
 * (`export *` over a dozen submodules), and spreading the original pulls the real
 * graph back in -- measured at roughly 4x import time for one small CLI suite,
 * which is often the very cost the mock exists to avoid. So: no NEW entries, and
 * convert the listed ones on contact, when a file is touched for another reason
 * or when it demonstrably breaks a sibling.
 *
 * To convert one, use a partial mock:
 *
 *   vi.mock("../config/config.js", async (importOriginal) => ({
 *     ...(await importOriginal<typeof import("../config/config.js")>()),
 *     loadConfig: vi.fn(),
 *   }));
 *
 * SOME WHOLESALE MOCKS ARE LOAD-BEARING. CHECK BEFORE CONVERTING.
 *
 * A wholesale factory is a defect when it is incidental -- the test does not care
 * about that module, it just needed one function stubbed, and the missing exports
 * break a sibling. It is DELIBERATE when the test is isolating itself from a graph
 * it must not evaluate. Spreading the original there re-imports exactly what the
 * mock exists to keep out, and the failure cascades into the next mock down.
 *
 * Worked example, 2026-08-16: the three files mocking
 * pi-embedded-runner/model.js wholesale look like this defect and are not.
 * Adding importOriginal pulls the real model.ts, which imports
 * plugins/provider-runtime.js -- also mocked in the same file -- and the run dies
 * on `No "prepareProviderDynamicModel" export ... on the mock`. Fixing that one
 * too would pull the plugin runtime the suite is built to avoid. Reverted.
 *
 * So the test is not "does it spread the original", it is "would the real module
 * be safe to evaluate here". If the answer is no, the wholesale factory is the
 * right shape and the fix belongs elsewhere -- usually in whatever sibling the
 * missing export broke.
 *
 * Then delete its line from ALLOWED_WHOLESALE_MOCKS below.
 */

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * Modules imported widely enough that replacing them wholesale can break a
 * sibling sharing the fork. Barrels first: they re-export whole subtrees, so a
 * mock listing two symbols silently drops dozens.
 */
const HIGH_TRAFFIC_MODULES = [
  "config/config.js",
  "config/sessions.js",
  "agents/subagent-registry.js",
  "gateway/call.js",
  "agents/auth-profiles.js",
] as const;

/** Directories the unit lane excludes; those run isolated or in their own lanes. */
const NON_UNIT_LANE_PREFIXES = [
  "src/gateway/",
  "src/browser/",
  "src/line/",
  "src/agents/",
  "src/auto-reply/",
  "src/commands/",
];

/** Known sites, baselined 2026-08-15. Remove entries as they are converted; never add. */
const ALLOWED_WHOLESALE_MOCKS = new Set([
  "src/acp/server.startup.test.ts|config/config.js",
  "src/acp/server.startup.test.ts|gateway/call.js",
  "src/channels/session.test.ts|config/sessions.js",
  "src/chat-catalog/transcript-metadata-backfill.test.ts|config/config.js",
  "src/chat-catalog/transcript-metadata-backfill.test.ts|config/sessions.js",
  "src/cli/browser-cli-inspect.test.ts|config/config.js",
  "src/cli/channel-auth.test.ts|config/config.js",
  "src/cli/command-secret-gateway.test.ts|gateway/call.js",
  "src/cli/config-cli.test.ts|config/config.js",
  "src/cli/daemon-cli.coverage.test.ts|gateway/call.js",
  "src/cli/daemon-cli/install.test.ts|config/config.js",
  "src/cli/daemon-cli/lifecycle-core.config-guard.test.ts|config/config.js",
  "src/cli/daemon-cli/lifecycle-core.test.ts|config/config.js",
  "src/cli/daemon-cli/lifecycle.test.ts|config/config.js",
  "src/cli/devices-cli.test.ts|gateway/call.js",
  "src/cli/directory-cli.test.ts|config/config.js",
  "src/cli/gateway-cli/register.option-collisions.test.ts|config/config.js",
  "src/cli/gateway-cli/run.option-collisions.test.ts|config/config.js",
  "src/cli/memory-cli.test.ts|config/config.js",
  "src/cli/nodes-cli.coverage.test.ts|config/config.js",
  "src/cli/nodes-cli.coverage.test.ts|gateway/call.js",
  "src/cli/nodes-cli/register.invoke.nodes-run-approval-timeout.test.ts|gateway/call.js",
  "src/cli/pairing-cli.test.ts|config/config.js",
  "src/cli/plugin-registry.test.ts|config/config.js",
  "src/cli/program/config-guard.test.ts|config/config.js",
  "src/cli/program/register.subclis.test.ts|config/config.js",
  "src/cli/qr-cli.test.ts|config/config.js",
  "src/cli/security-cli.test.ts|config/config.js",
  "src/cli/skills-cli.commands.test.ts|config/config.js",
  "src/cli/update-cli.test.ts|config/config.js",
  "src/cron/isolated-agent/session.test.ts|config/sessions.js",
  "src/cron/isolated-agent/subagent-followup.test.ts|agents/subagent-registry.js",
  "src/cron/isolated-agent/subagent-followup.test.ts|gateway/call.js",
  "src/infra/outbound/message.channels.test.ts|gateway/call.js",
  "src/infra/outbound/outbound-send-service.test.ts|config/sessions.js",
  "src/node-host/invoke-browser.test.ts|config/config.js",
  "src/plugins/status.test.ts|config/config.js",
  "src/wizard/setup.test.ts|agents/auth-profiles.js",
  "src/wizard/setup.test.ts|config/config.js",
]);

function collectTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      collectTestFiles(full, out);
    } else if (entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function findWholesaleMocks(): string[] {
  const found: string[] = [];
  for (const file of collectTestFiles(path.join(repoRoot, "src"))) {
    const rel = path.relative(repoRoot, file).split(path.sep).join("/");
    if (NON_UNIT_LANE_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      continue;
    }
    const source = fs.readFileSync(file, "utf8");
    for (const moduleId of HIGH_TRAFFIC_MODULES) {
      const escaped = moduleId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(
        `vi\\.(?:do)?mock\\(\\s*["'][^"']*${escaped}["']\\s*,\\s*`,
        "g",
      );
      for (const match of source.matchAll(pattern)) {
        // Inspect only THIS factory. A fixed-size window runs past the end of a
        // short factory into the next vi.mock call, and if that one happens to
        // use importOriginal the site is missed.
        const rest = source.slice(match.index + match[0].length);
        const nextMock = rest.search(/vi\.(?:do)?mock\(/);
        const factory = (nextMock === -1 ? rest : rest.slice(0, nextMock)).slice(0, 400);
        if (/importOriginal|importActual/.test(factory)) {
          continue;
        }
        found.push(`${rel}|${moduleId}`);
      }
    }
  }
  return [...new Set(found)].sort();
}

describe("wholesale module mocks in the shared unit lane", () => {
  const found = findWholesaleMocks();

  it("adds no new wholesale mock of a high-traffic module", () => {
    const added = found.filter((entry) => !ALLOWED_WHOLESALE_MOCKS.has(entry));
    expect(added).toEqual([]);
  });

  it("keeps the baseline honest as sites are converted", () => {
    // A stale allowlist hides progress and lets a converted site silently
    // regress, so entries must be removed once they are fixed.
    const stale = [...ALLOWED_WHOLESALE_MOCKS].filter((entry) => !found.includes(entry)).sort();
    expect(stale).toEqual([]);
  });

  it("still detects the pattern it is meant to catch", () => {
    // Guard against the matcher silently breaking and passing vacuously.
    expect(found.length).toBeGreaterThan(0);
  });
});
