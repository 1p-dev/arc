import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DANGEROUS_ACP_TOOL_NAMES, DANGEROUS_ACP_TOOLS, DEFAULT_GATEWAY_HTTP_TOOL_DENY } from "./dangerous-tools.js";

/**
 * Two deny-lists, three consumers, and nothing that compares them. The module
 * header says to keep them centralised "so runtime HTTP restrictions, security
 * audits, and ACP prompts don't drift" -- centralising the DATA does not stop
 * the consumers drifting, because each applies it differently and each is
 * tested on its own.
 *
 * A wrong entry here does not fail anything. It makes a high-risk tool
 * reachable, which is the one class of defect where a silent pass is the whole
 * problem.
 */

const srcRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(srcRoot, relativePath), "utf8");
}

/** Pulls a `new Set([...])` or `= [...]` string literal list out of a source file. */
function readStringSetConst(relativePath: string, constName: string): string[] {
  const source = readSource(relativePath);
  const match = new RegExp(`const\\s+${constName}\\s*=[^[]*\\[([^\\]]*)\\]`).exec(source);
  if (!match) {
    throw new Error(`${constName} not found in ${relativePath}; the guard cannot pass vacuously`);
  }
  return [...match[1].matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1]);
}

/**
 * Modules that consume a deny-list, and what each one does with it. A new
 * importer lands here first: the point is that adding a fourth surface is a
 * decision about which list it needs, not an import.
 */
const KNOWN_CONSUMERS: Record<string, string> = {
  "gateway/agent-tool-door.ts":
    "ENFORCES the gateway list: filters the denied names out of the tool set `/tools/invoke` and a harness's session MCP serve.",
  "acp/client.ts": "ENFORCES the ACP list: forces an explicit approval prompt instead of a silent yes.",
  "security/audit.ts": "REPORTS on the gateway list: warns when gateway.tools.allow puts a denied name back.",
};

function collectImporters(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      collectImporters(full, out);
      continue;
    }
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
      continue;
    }
    // Relative AND package-relative forms: security/audit.ts imports its
    // neighbour as "./dangerous-tools.js", which a security/-prefixed pattern
    // misses, and missing a consumer is the one failure this cannot afford.
    if (/from\s+["'][^"']*dangerous-tools\.js["']/.test(fs.readFileSync(full, "utf8"))) {
      out.push(path.relative(srcRoot, full).split(path.sep).join("/"));
    }
  }
  return out;
}

describe("dangerous tool deny-lists", () => {
  it("are non-empty and free of duplicates", () => {
    // A duplicate is harmless at runtime and a reliable sign of a bad merge in
    // exactly the file where a bad merge matters most.
    // Widened deliberately: `as const` gives each list a literal length, which
    // makes the emptiness check a compile-time tautology TS then rejects
    // outright. The check is meant to run against whatever a bad merge left
    // behind, so the pair has to reach it as an ordinary string array.
    const lists: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["DEFAULT_GATEWAY_HTTP_TOOL_DENY", DEFAULT_GATEWAY_HTTP_TOOL_DENY],
      ["DANGEROUS_ACP_TOOL_NAMES", DANGEROUS_ACP_TOOL_NAMES],
    ];
    for (const [name, list] of lists) {
      expect({ name, empty: list.length === 0 }).toEqual({ name, empty: false });
      expect({ name, unique: new Set(list).size }).toEqual({ name, unique: list.length });
    }
  });

  it("carry names in the shape a tool name actually takes", () => {
    // Tool names are matched by exact string on every surface, so an entry
    // that could never equal a real name is a silently dead deny rule.
    for (const name of [...DEFAULT_GATEWAY_HTTP_TOOL_DENY, ...DANGEROUS_ACP_TOOL_NAMES]) {
      expect({ name, wellFormed: /^[a-z0-9._-]+$/.test(name) }).toEqual({ name, wellFormed: true });
    }
  });

  it("keeps the exported Set in step with the array it is built from", () => {
    expect([...DANGEROUS_ACP_TOOLS].toSorted()).toEqual([...DANGEROUS_ACP_TOOL_NAMES].toSorted());
  });
});

describe("deny-lists versus the ACP silent-approve list", () => {
  // ACP auto-approves a small set of read-only tools without prompting. That
  // set lives in acp/client.ts and is maintained by hand, separately from both
  // deny-lists. An overlap is a tool that is dangerous by one definition and
  // silently approved by another.
  const safeAutoApprove = readStringSetConst("acp/client.ts", "SAFE_AUTO_APPROVE_TOOL_IDS");

  it("reads the ACP auto-approve list, so the checks below are not vacuous", () => {
    expect(safeAutoApprove.length).toBeGreaterThan(0);
  });

  it("never silently approves a tool the ACP list calls dangerous", () => {
    expect(safeAutoApprove.filter((name) => DANGEROUS_ACP_TOOLS.has(name))).toEqual([]);
  });

  it("never silently approves a tool the gateway denies over HTTP", () => {
    // The two lists have different jobs and neither is a subset of the other:
    // `cron` and `whatsapp_login` are gateway-denied but absent from the ACP
    // list. That is fine while they are not auto-approvable. This is the
    // assertion that keeps it fine.
    const gatewayDenied = new Set<string>(DEFAULT_GATEWAY_HTTP_TOOL_DENY);
    expect(safeAutoApprove.filter((name) => gatewayDenied.has(name))).toEqual([]);
  });
});

describe("deny-list consumers", () => {
  const importers = collectImporters(srcRoot).toSorted();

  it("finds the consumers by reading source, not by trusting this list", () => {
    expect(importers.length).toBeGreaterThan(0);
  });

  it("has a recorded purpose for every module that imports a deny-list", () => {
    expect(importers).toEqual(Object.keys(KNOWN_CONSUMERS).toSorted());
  });

  it("normalises the operator's tool names on both surfaces", () => {
    // These two read the SAME config field, `gateway.tools.allow`, and once
    // disagreed about what it said: enforcement compared exact strings while
    // the audit lowercased and trimmed first, so an entry of "Cron" made the
    // audit report a re-enabled dangerous tool that enforcement was still
    // denying. Both now read every name through the policy's one normaliser,
    // `normalizeToolName` (trim, lower case, `oc_` dropped, renames folded),
    // which is also what made `oc_sessions_spawn` meet its deny entry (#158).
    // They must keep moving together. The enforcement is the agent tool door
    // `/tools/invoke` and a harness's session MCP share (`agent-tool-door.ts`).
    const enforcement = readSource("gateway/agent-tool-door.ts");
    const audit = readSource("security/audit.ts");
    expect({
      enforcementNormalises: /normalizeToolName\(/.test(enforcement),
      auditNormalises: /normalizeToolName\(/.test(audit),
    }).toEqual({ enforcementNormalises: true, auditNormalises: true });
  });
});
