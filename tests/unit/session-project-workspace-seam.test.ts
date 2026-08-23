import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The seam #615's helper sits on.
 *
 * "Where a session's work belongs" is decided once, in the gateway
 * (easyclaw/src/agents/session-project-workspace.ts), because exec and the
 * other default-write paths live there. The data it needs lives in the
 * `workspaces` table, which the PLUGIN owns, so the plugin injects the reader
 * at boot over `openclaw/plugin-sdk/runtime`.
 *
 * That import is external in the plugin bundle (plugin/scripts/build.mjs), so
 * at runtime there is exactly one implementation and no twin. But the plugin
 * type-checks against a HAND-WRITTEN ambient declaration of that subpath
 * (plugin/src/types/openclaw-plugin-sdk.d.ts), and a hand-written declaration
 * can drift from the thing it describes without either side failing to build:
 * the gateway compiles against its own source, the plugin against the mirror.
 * A rename on the gateway side would leave the plugin compiling happily against
 * a function that no longer exists, and fail only at boot, in the one branch
 * nobody exercises locally.
 *
 * This test fails if the two disagree, in either direction.
 */

const repoRoot = path.resolve(__dirname, "../..");
const gatewaySource = fs.readFileSync(
  path.join(repoRoot, "easyclaw/src/agents/session-project-workspace.ts"),
  "utf8",
);
const pluginDeclarations = fs.readFileSync(
  path.join(repoRoot, "plugin/src/types/openclaw-plugin-sdk.d.ts"),
  "utf8",
);

/** The `openclaw/plugin-sdk/runtime` block of the plugin's ambient mirror. */
function runtimeDeclarationBlock(): string {
  const start = pluginDeclarations.indexOf('declare module "openclaw/plugin-sdk/runtime"');
  expect(start, "the plugin must declare openclaw/plugin-sdk/runtime").toBeGreaterThan(-1);
  const rest = pluginDeclarations.slice(start);
  const end = rest.indexOf("\n}");
  return rest.slice(0, end);
}

/** Exported value and type names, in declaration order. */
function exportedNames(source: string): string[] {
  return [...source.matchAll(/export\s+(?:declare\s+)?(?:function|const|type)\s+(\w+)/g)]
    .map((match) => match[1])
    .sort();
}

/** Field names of the `SessionProjectWorkspace` object type. */
function workspaceFields(source: string): string[] {
  const body = /SessionProjectWorkspace\s*=\s*\{([^}]*)\}/.exec(source)?.[1] ?? "";
  return [...body.matchAll(/(\w+)\s*:/g)].map((match) => match[1]).sort();
}

describe("session project workspace seam", () => {
  it("declares in the plugin exactly what the gateway exports", () => {
    expect(runtimeDeclarationBlock()).toBeTruthy();
    expect(exportedNames(runtimeDeclarationBlock())).toEqual(exportedNames(gatewaySource));
  });

  it("mirrors the workspace shape field for field", () => {
    const gatewayFields = workspaceFields(gatewaySource);
    expect(gatewayFields).not.toEqual([]);
    expect(workspaceFields(runtimeDeclarationBlock())).toEqual(gatewayFields);
  });

  it("names the workspace, which is the whole point of carrying it", () => {
    // A resolver that returned only a path would leave every result reading
    // like the bug: an absolute path that looks fine wherever it points.
    expect(workspaceFields(gatewaySource)).toContain("workspaceName");
  });
});
