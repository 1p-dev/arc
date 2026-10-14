import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The helper #615 sits on.
 *
 * "Where a session's work belongs" is decided once, in the runtime
 * (runtime/src/agents/session-project-workspace.ts), because exec and the
 * other default-write paths live there.
 *
 * This file used to hold the parity guard between that module and the plugin's
 * hand-written ambient mirror (plugin/src/types/player-one-plugin-sdk.d.ts).
 * The mirror retired with the plugin: there is one implementation, compiled
 * from runtime source everywhere, so the drift the guard watched for cannot
 * happen any more. What survives is the shape pin the mirror cases leaned on.
 */

const repoRoot = path.resolve(__dirname, "../..");
const gatewaySource = fs.readFileSync(
  path.join(repoRoot, "runtime/src/agents/session-project-workspace.ts"),
  "utf8",
);

/** Field names of the `SessionProjectWorkspace` object type. */
function workspaceFields(source: string): string[] {
  const body = /SessionProjectWorkspace\s*=\s*\{([^}]*)\}/.exec(source)?.[1] ?? "";
  return [...body.matchAll(/(\w+)\s*:/g)].map((match) => match[1]).sort();
}

describe("session project workspace seam", () => {
  it("names the workspace, which is the whole point of carrying it", () => {
    // A resolver that returned only a path would leave every result reading
    // like the bug: an absolute path that looks fine wherever it points.
    expect(workspaceFields(gatewaySource)).toContain("workspaceName");
  });
});
