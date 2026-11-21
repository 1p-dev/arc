import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, CODEX_ACP_VERSION, CODEX_HARNESS } from "../../canon/harnesses/index.js";
import { classifyAgentCommand, describeAdapterFetchFailure, parseNpmFetchFailure } from "./adapter-source.js";

// What npx printed when it could not fetch an adapter, as an ACP client saw it before initialize (captured under
// acpx 0.12.1 and npm 10 on 2026-09-25: an unreachable registry, and a version the registry lacks), trimmed.
const ACPX_ECONNREFUSED =
  "ACP agent exited before initialize completed (exit=1, signal=null): npm error code ECONNREFUSED npm error syscall " +
  "connect npm error errno ECONNREFUSED npm error FetchError: request to http://127.0.0.1:9/@agentclientprotocol%2fcodex-acp " +
  "failed, reason: connect ECONNREFUSED 127.0.0.1:9 npm error at ClientRequest.<anonymous> " +
  "(/usr/lib/node_modules/npm/node_modules/minipass-fetch/lib/index.js:130:14) npm error at ClientRequest.emit " +
  "(node:events:519:28) { npm error code: 'ECONNREFUSED', npm error errno: 'ECONNREFUSED' npm error } npm error " +
  "npm error If you are behind a proxy, please make sure that the npm error 'proxy' config is set properly.";
const ACPX_ETARGET =
  "ACP agent exited before initialize completed (exit=1, signal=null): npm error code ETARGET npm error notarget No " +
  "matching version found for @agentclientprotocol/codex-acp@99.0.0. npm error notarget In most cases you or one of " +
  "your dependencies are requesting npm error notarget a package version that doesn't exist. npm notice npm notice " +
  "New major version of npm available!";

describe("classifyAgentCommand", () => {
  it.each([
    ["npx -y @player-one-fixture/l17-adapter@^1.0.0", { kind: "bundled", package: "@player-one-fixture/l17-adapter" }],
    ["npx l17-adapter", { kind: "bundled", package: "l17-adapter" }],
    [
      "npm exec --yes --package=@player-one-fixture/l17-adapter@1.2.3 -- l17-adapter",
      { kind: "bundled", package: "@player-one-fixture/l17-adapter" },
    ],
    ["npm exec l17-adapter@2", { kind: "bundled", package: "l17-adapter" }],
    ["pnpm dlx l17-adapter", { kind: "bundled", package: "l17-adapter" }],
    ["uvx l17-adapter acp", { kind: "bundled", package: "l17-adapter" }],
    ["/usr/local/bin/npx -y l17-adapter", { kind: "bundled", package: "l17-adapter" }],
    ["l17-cli --acp", { kind: "path", command: "l17-cli" }],
    ["/opt/tools/l17-cli acp", { kind: "path", command: "l17-cli" }],
    ['"/opt/my tools/l17-cli" acp', { kind: "path", command: "l17-cli" }],
    ["npm run l17", { kind: "path", command: "npm" }],
  ])("%s", (command, expected) => {
    expect(classifyAgentCommand(command)).toEqual(expected);
  });

  it("is undefined for an empty command", () => {
    expect(classifyAgentCommand("   ")).toBeUndefined();
  });
});

describe("parseNpmFetchFailure", () => {
  it("reads a network failure's reason", () => {
    expect(parseNpmFetchFailure(ACPX_ECONNREFUSED)).toEqual({
      code: "ECONNREFUSED",
      reason: "connect ECONNREFUSED 127.0.0.1:9",
    });
  });

  it("reads a missing version's detail", () => {
    expect(parseNpmFetchFailure(ACPX_ETARGET)).toEqual({
      code: "ETARGET",
      reason: "No matching version found for @agentclientprotocol/codex-acp@99.0.0.",
    });
  });

  it("reads a 404's detail, and npm's older ERR! spelling", () => {
    expect(
      parseNpmFetchFailure(
        "npm ERR! code E404 npm ERR! 404 Not Found - GET https://registry.npmjs.org/@player-one-fixture%2fl17 - Not found npm ERR! 404",
      ),
    ).toEqual({
      code: "E404",
      reason: "Not Found - GET https://registry.npmjs.org/@player-one-fixture%2fl17 - Not found",
    });
  });

  it("falls back to the code, and is undefined without one", () => {
    expect(parseNpmFetchFailure("npm error code EAI_AGAIN")).toEqual({ code: "EAI_AGAIN", reason: "npm EAI_AGAIN" });
    expect(parseNpmFetchFailure("Authentication required (code -32000)")).toBeUndefined();
  });
});

describe("describeAdapterFetchFailure", () => {
  const pinned = `npx -y @agentclientprotocol/codex-acp@${CODEX_ACP_VERSION}`;

  it("names the adapter and the version Player One tried to fetch, and the reason", () => {
    expect(describeAdapterFetchFailure({ harness: "codex", command: pinned, text: ACPX_ECONNREFUSED })).toBe(
      `Player One couldn't fetch its codex adapter (@agentclientprotocol/codex-acp@${CODEX_ACP_VERSION}): connect ECONNREFUSED 127.0.0.1:9`,
    );
  });

  it("never blames a CLI on PATH, and ignores other failures", () => {
    expect(describeAdapterFetchFailure({ harness: "gemini", command: "gemini --acp", text: ACPX_ECONNREFUSED })).toBe(
      undefined,
    );
    expect(describeAdapterFetchFailure({ harness: "codex", command: pinned, text: "spawn ENOENT" })).toBeUndefined();
  });
});

describe("the adapters the definitions pin", () => {
  it("are packages npx fetches at an exact version, so a notice names the fetch and never a CLI on PATH", () => {
    for (const definition of [CLAUDE_HARNESS, CODEX_HARNESS]) {
      expect(definition.acp.command).toMatch(/@\d+\.\d+\.\d+$/u);
      expect(classifyAgentCommand(definition.acp.command)).toEqual({
        kind: "bundled",
        package: definition.acp.adapter?.package,
      });
    }
  });
});
