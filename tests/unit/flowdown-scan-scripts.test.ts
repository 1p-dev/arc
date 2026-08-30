/**
 * Characterisation pins for `flowdown_scan_scripts`, which had NO test at all --
 * no suite in any lane named the tool, the factory or the module.
 *
 * Chunk 17, lane 17B. Written green against the module in `plugin/src`, then repointed with it at
 * `easyclaw/src/agents/tools/flowdown/flowdown-scan-scripts.ts`,
 * then repointed with it at `easyclaw/src/agents/tools/flowdown/flowdown-scan-scripts.ts`.
 *
 * The tool is a compile gate: the compiler skill tells the worker it MUST run
 * this before `flow_build` and refuse the build on any error-severity finding.
 * So `passed` is the contract, and each detector is the reason `passed` is ever
 * false. It exists because of one live incident (zendesk-draft-replies on mai,
 * 2026-05-16): helper scripts carried `/home/node/.openclaw/skills/zendesk/scripts/zd`
 * from another tenant's container, smoke short-circuited on fixtures, and the
 * first real run crashed. Each pin below is one half of that incident.
 *
 * The detectors are deliberately narrow, so the pins carry the NEGATIVE cases
 * too: a scanner that flagged every line would be ignored, and a scanner nobody
 * reads is the same as no scanner.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FlowdownScanScriptsInput,
  createFlowdownScanScriptsTool,
} from "../../easyclaw/src/agents/tools/flowdown/flowdown-scan-scripts.js";

type Finding = {
  script: string;
  line: number;
  kind: string;
  match: string;
  severity: "error" | "warning";
  suggestion: string;
};
type ScanResult = {
  flowDir: string;
  scriptsScanned: number;
  errorCount: number;
  warningCount: number;
  passed: boolean;
  findings: Finding[];
};

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "flowdown-scan-scripts-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

/** Write a helper script into `flows/<flow>/scripts/` and return the flow dir. */
function seed(flow: string, files: Record<string, string>): string {
  const flowDir = join(workspaceDir, "flows", flow);
  mkdirSync(join(flowDir, "scripts"), { recursive: true });
  writeFileSync(join(flowDir, "FLOW.md"), "# Flow\n", "utf8");
  for (const [name, body] of Object.entries(files)) {
    const target = join(flowDir, "scripts", name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, body, "utf8");
  }
  return flowDir;
}

async function scan(params: Record<string, unknown>): Promise<ScanResult | { error: string }> {
  const tool = createFlowdownScanScriptsTool(workspaceDir);
  const result = (await tool.execute("call", params)) as {
    content: { type: string; text: string }[];
  };
  return JSON.parse(result.content[0].text);
}

describe("flowdown_scan_scripts: the tool's advertised identity", () => {
  it("keeps its name, label and parameter schema", () => {
    const tool = createFlowdownScanScriptsTool(workspaceDir);
    expect(tool.name).toBe("flowdown_scan_scripts");
    expect(tool.label).toBe("Flowdown Scan Scripts");
    expect(tool.parameters).toBe(FlowdownScanScriptsInput);
    expect(FlowdownScanScriptsInput.required).toEqual(["flowPath"]);
    expect(Object.keys(FlowdownScanScriptsInput.properties).toSorted()).toEqual([
      "extraScriptDirs",
      "flowPath",
    ]);
  });

  it("still tells the compile worker to refuse the build on an error finding", () => {
    // Prompt-visible bytes: this sentence is what makes the tool a gate rather
    // than a report.
    expect(createFlowdownScanScriptsTool(workspaceDir).description).toContain(
      "Compile workers MUST run this before `flow_build` and refuse the build if any error-severity finding lands.",
    );
  });
});

describe("flowdown_scan_scripts: what it looks at", () => {
  it("refuses a call with no flow path", async () => {
    expect(await scan({})).toEqual({ error: "missing_flowPath" });
  });

  it("reports the resolved path when nothing is there", async () => {
    const result = (await scan({ flowPath: "flows/absent" })) as { error: string; path: string };
    expect(result.error).toBe("not_found");
    expect(result.path).toBe(join(workspaceDir, "flows", "absent"));
  });

  it("accepts the FLOW.md file and scans its directory's scripts", async () => {
    const flowDir = seed("demo", { "run.sh": "echo hello\n" });
    const result = (await scan({ flowPath: join(flowDir, "FLOW.md") })) as ScanResult;
    expect(result.flowDir).toBe(flowDir);
    expect(result.scriptsScanned).toBe(1);
  });

  it("accepts the flow directory itself, and a path relative to the workspace", async () => {
    seed("demo", { "run.sh": "echo hello\n" });
    const result = (await scan({ flowPath: "flows/demo" })) as ScanResult;
    expect(result.flowDir).toBe(join(workspaceDir, "flows", "demo"));
    expect(result.scriptsScanned).toBe(1);
  });

  it("scans nested directories but skips node_modules and dot-directories", async () => {
    const flowDir = seed("demo", { "run.sh": "echo a\n" });
    mkdirSync(join(flowDir, "scripts", "lib"), { recursive: true });
    mkdirSync(join(flowDir, "scripts", "node_modules"), { recursive: true });
    mkdirSync(join(flowDir, "scripts", ".cache"), { recursive: true });
    writeFileSync(join(flowDir, "scripts", "lib", "helper.py"), "print(1)\n", "utf8");
    writeFileSync(join(flowDir, "scripts", "node_modules", "dep.js"), "x\n", "utf8");
    writeFileSync(join(flowDir, "scripts", ".cache", "old.js"), "x\n", "utf8");
    expect(((await scan({ flowPath: "flows/demo" })) as ScanResult).scriptsScanned).toBe(2);
  });

  it("scans only script extensions", async () => {
    seed("demo", { "run.sh": "echo a\n", "notes.md": "/home/node/x\n", "data.json": "{}\n" });
    expect(((await scan({ flowPath: "flows/demo" })) as ScanResult).scriptsScanned).toBe(1);
  });

  it("scans extra directories too, absolute or workspace-relative", async () => {
    seed("demo", {});
    mkdirSync(join(workspaceDir, "shared"), { recursive: true });
    writeFileSync(join(workspaceDir, "shared", "common.sh"), "echo shared\n", "utf8");
    expect(
      ((await scan({ flowPath: "flows/demo", extraScriptDirs: ["shared"] })) as ScanResult)
        .scriptsScanned,
    ).toBe(1);
    expect(
      (
        (await scan({
          flowPath: "flows/demo",
          extraScriptDirs: [join(workspaceDir, "shared")],
        })) as ScanResult
      ).scriptsScanned,
    ).toBe(1);
  });

  it("passes a flow with no scripts directory at all", async () => {
    const flowDir = join(workspaceDir, "flows", "bare");
    mkdirSync(flowDir, { recursive: true });
    const result = (await scan({ flowPath: "flows/bare" })) as ScanResult;
    expect(result).toMatchObject({ scriptsScanned: 0, passed: true, findings: [] });
  });
});

describe("flowdown_scan_scripts: the four detectors", () => {
  async function only(script: string): Promise<Finding[]> {
    seed("demo", { "run.sh": script });
    return ((await scan({ flowPath: "flows/demo" })) as ScanResult).findings;
  }

  /**
   * OBSERVED: the reported `match` is the HOME PREFIX, not the whole path --
   * the character class excludes `/`, so the capture is `/home/<user>` and
   * stops there. The finding still points at the right line, which is what the
   * worker acts on, but a reader expecting the offending path in `match` gets
   * two segments of it.
   */
  it("flags a hardcoded user-home path as an error, with the line number", async () => {
    const findings = await only("#!/bin/sh\nexec /home/node/bin/thing\n");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      line: 2,
      kind: "hardcoded_user_home",
      match: "/home/node",
      severity: "error",
    });
    expect(findings[0].suggestion).toContain("$HOME");
  });

  it.each([["<home>/x"], ["/root/x"], ["/var/lib/thing/x"]])(
    "flags %s as a user-home path too",
    async (path) => {
      const findings = await only(`cat ${path}\n`);
      expect(findings.map((f) => f.kind)).toContain("hardcoded_user_home");
    },
  );

  /**
   * The incident in one line. The suggestion names the skill and the path so the
   * worker can either declare the dependency or drop it, which is the choice the
   * zendesk flow never got to make.
   */
  it("flags an external skill reference and names the skill in the suggestion", async () => {
    const findings = await only('ZD="$HOME/.openclaw/skills/zendesk/scripts/zd"\n');
    const skill = findings.find((f) => f.kind === "external_skill_ref");
    expect(skill).toBeDefined();
    expect(skill!.severity).toBe("error");
    expect(skill!.suggestion).toContain('the "zendesk" skill');
    expect(skill!.suggestion).toContain("skill:zendesk");
  });

  it("flags a bare call to a known workspace-installed binary", async () => {
    const findings = await only("zd tickets list\n");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: "bare_binary_call",
      match: "zd",
      severity: "error",
    });
  });

  it("does not mistake an assignment or a member access for a bare call", async () => {
    expect(await only("zd=/usr/bin/true\n")).toEqual([]);
    expect(await only("zd.push(1)\n")).toEqual([]);
  });

  it("flags a hardcoded non-system binary path as a WARNING, not an error", async () => {
    const findings = await only("/opt/acme/bin/tool --run\n");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: "hardcoded_abs_binary",
      match: "/opt/acme/bin/tool",
      severity: "warning",
    });
  });

  it("trusts /usr/bin and /bin", async () => {
    expect(await only("/usr/bin/env node x.js\n/bin/sh -c true\n")).toEqual([]);
  });

  it("ignores comments and blank lines", async () => {
    expect(await only("# uses /home/node/bin/thing\n\n   \n")).toEqual([]);
  });

  it("reports several findings from one line when several patterns match", async () => {
    const findings = await only("zd --config /home/node/.zd\n");
    expect(findings.map((f) => f.kind).toSorted()).toEqual([
      "bare_binary_call",
      "hardcoded_user_home",
    ]);
  });
});

describe("flowdown_scan_scripts: the verdict", () => {
  it("passes with warnings but fails with errors, and counts each separately", async () => {
    seed("demo", {
      "warn.sh": "/opt/acme/bin/tool\n",
      "err.sh": "exec /home/node/bin/thing\n",
    });
    const result = (await scan({ flowPath: "flows/demo" })) as ScanResult;
    expect(result).toMatchObject({
      scriptsScanned: 2,
      errorCount: 1,
      warningCount: 1,
      passed: false,
    });
  });

  it("passes when only warnings land", async () => {
    seed("demo", { "warn.sh": "/usr/local/bin/tool\n" });
    expect(await scan({ flowPath: "flows/demo" })).toMatchObject({
      errorCount: 0,
      warningCount: 1,
      passed: true,
    });
  });

  it("names the script by absolute path in every finding", async () => {
    const flowDir = seed("demo", { "run.sh": "exec /home/node/bin/thing\n" });
    const result = (await scan({ flowPath: "flows/demo" })) as ScanResult;
    expect(result.findings[0].script).toBe(join(flowDir, "scripts", "run.sh"));
  });
});
