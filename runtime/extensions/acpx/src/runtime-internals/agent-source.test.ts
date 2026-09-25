import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { classifyAgentCommand, parseAcpxStatusAgentCommand } from "./agent-source.js";

describe("classifyAgentCommand", () => {
  it.each([
    ["npx -y @easy-fixture/l17-adapter@^1.0.0", { kind: "bundled", package: "@easy-fixture/l17-adapter" }],
    ["npx l17-adapter", { kind: "bundled", package: "l17-adapter" }],
    [
      "npm exec --yes --package=@easy-fixture/l17-adapter@1.2.3 -- l17-adapter",
      { kind: "bundled", package: "@easy-fixture/l17-adapter" },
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

describe("parseAcpxStatusAgentCommand", () => {
  it("reads the agent line of a text status", () => {
    expect(parseAcpxStatusAgentCommand("session: -\nagent: l17-cli --acp\nstatus: no-session\n")).toBe("l17-cli --acp");
  });

  it("is undefined without an agent line, or with an empty one", () => {
    expect(parseAcpxStatusAgentCommand('{"status":"no-session"}\n')).toBeUndefined();
    expect(parseAcpxStatusAgentCommand("agent: -\n")).toBeUndefined();
  });
});

// The shipped acpx's own answer, so a change to its status wording or its
// built-in registry fails here rather than in a notice. It runs the real acpx
// CLI with a throwaway HOME and cwd; `status` starts no agent.
describe("the shipped acpx's resolved agent commands", () => {
  const require = createRequire(import.meta.url);
  const acpxRoot = path.dirname(require.resolve("acpx/package.json"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "l17-acpx-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "l17-acpx-cwd-"));

  afterAll(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function statusAgentLine(args: string[]): string | undefined {
    const bin = (JSON.parse(fs.readFileSync(path.join(acpxRoot, "package.json"), "utf8")) as { bin: { acpx: string } })
      .bin.acpx;
    const result = spawnSync(process.execPath, [path.join(acpxRoot, bin), "--format", "text", "--cwd", cwd, ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: home },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(0);
    return parseAcpxStatusAgentCommand(result.stdout);
  }

  it("is the acpx version the plugin pins", () => {
    const installed = (JSON.parse(fs.readFileSync(path.join(acpxRoot, "package.json"), "utf8")) as { version: string })
      .version;
    const manifest = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../package.json");
    const pinned = (JSON.parse(fs.readFileSync(manifest, "utf8")) as { dependencies: { acpx: string } }).dependencies
      .acpx;
    expect(installed).toBe(pinned);
  });

  it.each([
    ["codex", { kind: "bundled", package: "@agentclientprotocol/codex-acp" }],
    ["claude", { kind: "bundled", package: "@agentclientprotocol/claude-agent-acp" }],
    ["gemini", { kind: "path", command: "gemini" }],
    ["kimi", { kind: "path", command: "kimi" }],
  ])("%s", (agent, expected) => {
    const command = statusAgentLine([agent, "status"]);
    expect(command).toBeDefined();
    expect(classifyAgentCommand(command ?? "")).toEqual(expected);
  });
});
