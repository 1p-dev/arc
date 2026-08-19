import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALIAS_TARGET_ALLOWLIST } from "../../plugin/src/dynamic-tools/alias-targets.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf8");

/**
 * An alias target was approved for WHAT IT RETURNS, but the allowlist only
 * pins its NAME. A new field cannot reach a jailed caller -- the alias projects
 * through the author's field whitelist -- but an existing field whose CONTENT
 * changes still passes, because the name never changed. `publicUrl` keeps being
 * forwarded after it starts carrying an internal address, and nothing notices.
 *
 * So pin the shape too. If an approved target's output changes, this fails and
 * a person decides whether the approval still holds. Deliberately a test rather
 * than a runtime check: enforcing at call time would take live customer-facing
 * bots down whenever someone edited a tool, which trades a rare quiet risk for
 * a frequent loud outage.
 */
function returnedKeys(source: string, marker: string, end: string): string[] {
  const start = source.indexOf(marker);
  expect(start, `could not find "${marker}" -- the target was restructured`).toBeGreaterThan(-1);
  const stop = source.indexOf(end, start + marker.length);
  expect(stop, `could not find the end of the returned object after "${marker}"`).toBeGreaterThan(-1);
  const block = source.slice(start + marker.length, stop);
  // Object literals use both `key: value` and shorthand `key,`. Match the
  // property name at the start of a line, either form, and ignore anything
  // that is not a plain property.
  const keys = new Set<string>();
  for (const [, key] of block.matchAll(/^\s+(\w+)\s*[,:]/gm)) keys.add(key);
  expect(keys.size, `extracted no keys after "${marker}" -- fix the reader, do not weaken the pin`).toBeGreaterThan(0);
  return [...keys];
}

describe("approved alias targets still return what they were approved for", () => {
  it("covers every name in the allowlist", () => {
    // A new allowlist entry must arrive with its shape pinned here too,
    // otherwise this file quietly stops covering the thing it exists for.
    expect([...ALIAS_TARGET_ALLOWLIST].toSorted()).toEqual(["env_info", "list_flows"]);
  });

  it("env_info returns exactly the approved instance facts", () => {
    const keys = returnedKeys(read("plugin/src/tools/env-info.ts"), "return ok({", "});");
    expect(keys.toSorted()).toEqual([
      "commit",
      "instanceDomain",
      "instanceId",
      "instancePlan",
      "note",
      "publicUrl",
      "version",
    ]);
    // Approved because none of these is a secret and none depends on the
    // caller. If that stops being true for any ONE of them, the approval is
    // stale even though the name and the field list are unchanged.
  });

  it("list_flows returns exactly the approved catalogue fields", () => {
    const source = read("plugin/src/tools/flow-admin.ts");
    const slim = returnedKeys(source, "function slim(f: FlowSummary) {", "\n}");
    expect(slim.toSorted()).toEqual([
      "declaredTriggerCount",
      "description",
      "name",
      "path",
      "stepCount",
      "workspaceId",
      "workspaceName",
    ]);
    // `path` and `workspaceName` describe this instance's internal layout, so
    // widening this shape is a decision about what a member of the public may
    // see, not a refactor.
  });
});
