import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isGatewayArgv } from "../infra/gateway-process-argv.js";
import { isMainModule } from "../infra/is-main.js";
import { CLI_COMMAND_NAME, CLI_WRAPPER_ENTRY_PAIRS, PLAYER_ONE_CLI_LAUNCHER } from "./cli-launcher.js";

/**
 * Every module that branches on the launcher's BASENAME must read it from the
 * canon.
 *
 * The file census for `1p.mjs` finds the Dockerfiles, `start.sh` and the
 * scripts, and all of those fail loudly. The five basename readers do not: they
 * fail by quietly answering "no". `isMainModule` answering no means the CLI
 * runs no entry-point code and exits 0; `isGatewayArgv` answering no means a
 * running runtime stops being recognised by restart and stale-pid cleanup.
 * Nothing throws, so the pin has to be the thing that notices.
 */

const source = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");

describe("the canon launcher", () => {
  it("is named after the command", () => {
    expect(CLI_COMMAND_NAME).toBe("1p");
    expect(PLAYER_ONE_CLI_LAUNCHER).toBe("1p.mjs");
    expect(CLI_WRAPPER_ENTRY_PAIRS).toEqual([{ wrapperBasename: "1p.mjs", entryBasename: "entry.js" }]);
  });
});

describe("the entry-point guard", () => {
  it("treats the built entry as main when the launcher started it", () => {
    expect(
      isMainModule({
        currentFile: "/app/dist/entry.js",
        argv: ["/usr/bin/node", `/app/${PLAYER_ONE_CLI_LAUNCHER}`, "gateway", "--bind", "lan"],
        env: {},
        cwd: "/app",
        wrapperEntryPairs: [...CLI_WRAPPER_ENTRY_PAIRS],
      }),
    ).toBe(true);
  });

  it("does not treat it as main for an unrelated wrapper", () => {
    // The control. The case above would also pass against a guard that had
    // simply started answering true.
    expect(
      isMainModule({
        currentFile: "/app/dist/entry.js",
        argv: ["/usr/bin/node", "/app/some-other-wrapper.mjs", "gateway"],
        env: {},
        cwd: "/app",
        wrapperEntryPairs: [...CLI_WRAPPER_ENTRY_PAIRS],
      }),
    ).toBe(false);
  });

  it("is stated once: entry.ts reads the canon rather than repeating the list", () => {
    const entry = source("../entry.ts");
    expect(entry).toContain("CLI_WRAPPER_ENTRY_PAIRS");
    expect(entry).not.toContain("wrapperBasename:");
  });
});

describe("recognising a running gateway by its argv", () => {
  it("recognises the container command through the launcher", () => {
    expect(isGatewayArgv(["node", `/app/${PLAYER_ONE_CLI_LAUNCHER}`, "gateway", "--bind", "lan", "--port", "18789"])).toBe(
      true,
    );
  });

  it("recognises the installed command", () => {
    expect(isGatewayArgv([`/usr/local/bin/${CLI_COMMAND_NAME}`, "gateway"])).toBe(true);
  });

  it("still refuses an argv that is not a gateway", () => {
    expect(isGatewayArgv(["node", `/app/${PLAYER_ONE_CLI_LAUNCHER}`, "status"])).toBe(false);
    expect(isGatewayArgv(["node", "/app/unrelated.mjs", "gateway"])).toBe(false);
  });
});

describe("the other basename readers name the canon, not a literal", () => {
  // These answer "no" rather than throwing when they meet an unknown launcher,
  // so a literal left behind in any of them is invisible until a tenant boots.
  // Reading the source is the cheap standing check that the single owner
  // really is the only owner; the behaviour each one guards is pinned in its
  // own suite.
  it.each([
    { file: "../agents/context.ts", reads: "PLAYER_ONE_CLI_LAUNCHER" },
    { file: "../infra/gateway-process-argv.ts", reads: "PLAYER_ONE_CLI_LAUNCHER" },
    { file: "../cli/update-cli/shared.ts", reads: "PLAYER_ONE_CLI_LAUNCHER" },
    { file: "../commands/doctor-completion.ts", reads: "PLAYER_ONE_CLI_LAUNCHER" },
  ])("$file", ({ file, reads }) => {
    const text = source(file);
    expect(text).toContain(reads);
    expect(text).not.toContain('"1p.mjs"');
  });
});
