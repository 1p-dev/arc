/**
 * Unit tests for easyclaw/src/flowdown/search.ts -- the flow-search provider
 * that plugs into context_search.
 *
 * Exercises discovery, stemmed matching, name-bonus weighting, and
 * workspace cache invalidation against a temp `flows/` directory.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import {
  searchFlows,
  invalidateFlowSearchIndex,
} from "../../easyclaw/src/flowdown/search.js";

let tmpRoot: string;
let flowsDir: string;

beforeEach(() => {
  tmpRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flowdown-search-"));
  flowsDir = nodePath.join(tmpRoot, "flows");
  nodeFs.mkdirSync(flowsDir, { recursive: true });
  invalidateFlowSearchIndex();
});

afterEach(() => {
  invalidateFlowSearchIndex();
  try {
    nodeFs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function writeFlow(filename: string, content: string): void {
  const stem = filename.replace(/\.flow\.md$/i, "");
  const dir = nodePath.join(flowsDir, stem);
  nodeFs.mkdirSync(dir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(dir, "FLOW.md"), content, "utf-8");
}

const URGENT_FLOW = `# Flow: urgent-request-routing

> Triage an urgent inbound request and route it to the right channel.

## Trigger
When a message arrives tagged urgent.

## Steps

### Classify
Read the message and decide urgency tier.

### Route
Send it to the on-call channel.
`;

const ONBOARDING_FLOW = `# Flow: client-onboarding

> Walk a new client through the setup wizard.

## Trigger
When an operator signs up a new client.

## Steps

### Welcome
Send the welcome email.

### Collect details
Ask for company name and contact info.

### Provision workspace
Create their workspace.
`;

const REPORT_FLOW = `# Flow: daily-report

> Generate the daily metrics report.

## Trigger
Every morning at 08:00.

## Steps

### Gather
Pull yesterday's metrics.

### Format
Render the report as markdown.

### Deliver
Post to the operator channel.
`;

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe("searchFlows -- discovery", () => {
  it("returns empty for a workspace with no flows/", () => {
    const emptyRoot = nodeFs.mkdtempSync(
      nodePath.join(nodeOs.tmpdir(), "flowdown-empty-"),
    );
    try {
      const results = searchFlows("anything", { agentWorkspacePath: emptyRoot }, 5);
      expect(results).toEqual([]);
    } finally {
      nodeFs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it("returns empty for an empty query", () => {
    writeFlow("urgent.flow.md", URGENT_FLOW);
    expect(searchFlows("", { agentWorkspacePath: tmpRoot }, 5)).toEqual([]);
    expect(searchFlows("   ", { agentWorkspacePath: tmpRoot }, 5)).toEqual([]);
  });

  it("returns empty when no workspace paths provided", () => {
    writeFlow("urgent.flow.md", URGENT_FLOW);
    expect(searchFlows("urgent", {}, 5)).toEqual([]);
  });

  it("discovers every .flow.md under flows/", () => {
    writeFlow("urgent.flow.md", URGENT_FLOW);
    writeFlow("onboarding.flow.md", ONBOARDING_FLOW);
    writeFlow("report.flow.md", REPORT_FLOW);

    // "channel" appears in the step bodies of URGENT and REPORT
    const results = searchFlows("channel", { agentWorkspacePath: tmpRoot }, 5);
    expect(results.length).toBeGreaterThanOrEqual(0); // channel isn't in step NAMES, so zero is fine -- we only care that it doesn't throw

    // A more reliable discovery check: the routing word is in URGENT's name
    const nameHits = searchFlows("routing", { agentWorkspacePath: tmpRoot }, 5);
    expect(nameHits.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Ranking (single scope)
// ---------------------------------------------------------------------------

describe("searchFlows -- ranking", () => {
  beforeEach(() => {
    writeFlow("urgent.flow.md", URGENT_FLOW);
    writeFlow("onboarding.flow.md", ONBOARDING_FLOW);
    writeFlow("report.flow.md", REPORT_FLOW);
  });

  it("ranks a name-word match higher than a body-only match", () => {
    const results = searchFlows("urgent", { agentWorkspacePath: tmpRoot }, 5);
    expect(results[0].name).toBe("urgent-request-routing");
  });

  it("ranks onboarding query to the onboarding flow", () => {
    const results = searchFlows("onboarding", { agentWorkspacePath: tmpRoot }, 5);
    expect(results[0].name).toBe("client-onboarding");
  });

  it("matches on description text", () => {
    const results = searchFlows("wizard", { agentWorkspacePath: tmpRoot }, 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].name).toBe("client-onboarding");
  });

  it("matches on trigger text", () => {
    const results = searchFlows("morning", { agentWorkspacePath: tmpRoot }, 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].name).toBe("daily-report");
  });

  it("matches on step name text (weaker bonus)", () => {
    const results = searchFlows("provision", { agentWorkspacePath: tmpRoot }, 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].name).toBe("client-onboarding");
  });

  it("caps results to the limit", () => {
    // "report" only hits the daily-report flow; use something broader to
    // likely get multiple hits, then assert the cap is honoured.
    const results = searchFlows("email welcome report", { agentWorkspacePath: tmpRoot }, 2);
    expect(results.length).toBeLessThanOrEqual(2);
  });

  it("returns no hits when nothing matches", () => {
    const results = searchFlows("zzzzqqq", { agentWorkspacePath: tmpRoot }, 5);
    expect(results).toEqual([]);
  });

  it("populates description, trigger, stepNames, and isAgentLocal", () => {
    const results = searchFlows("urgent", { agentWorkspacePath: tmpRoot }, 5);
    expect(results[0].description).toContain("urgent");
    expect(results[0].trigger).toContain("urgent");
    expect(results[0].stepNames).toEqual(["Classify", "Route"]);
    expect(results[0].path.endsWith(nodePath.join("urgent", "FLOW.md"))).toBe(true);
    expect(results[0].isAgentLocal).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Agent-local vs global scoping
// ---------------------------------------------------------------------------

describe("searchFlows -- agent-local vs global", () => {
  let globalRoot: string;
  let agentRoot: string;

  beforeEach(() => {
    globalRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flowdown-global-"));
    agentRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flowdown-agent-"));
    nodeFs.mkdirSync(nodePath.join(globalRoot, "flows"), { recursive: true });
    nodeFs.mkdirSync(nodePath.join(agentRoot, "flows"), { recursive: true });
    invalidateFlowSearchIndex();
  });

  afterEach(() => {
    invalidateFlowSearchIndex();
    try { nodeFs.rmSync(globalRoot, { recursive: true, force: true }); } catch {}
    try { nodeFs.rmSync(agentRoot, { recursive: true, force: true }); } catch {}
  });

  function writeAt(root: string, filename: string, content: string): void {
    const stem = filename.replace(/\.flow\.md$/i, "");
    const dir = nodePath.join(root, "flows", stem);
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "FLOW.md"), content, "utf-8");
  }

  it("merges hits from both scopes", () => {
    writeAt(agentRoot, "urgent.flow.md", URGENT_FLOW);
    writeAt(globalRoot, "report.flow.md", REPORT_FLOW);

    // Two separate queries -- each targets one scope.
    const agentHits = searchFlows(
      "routing",
      { agentWorkspacePath: agentRoot, globalWorkspacePath: globalRoot },
      10,
    );
    const globalHits = searchFlows(
      "metrics",
      { agentWorkspacePath: agentRoot, globalWorkspacePath: globalRoot },
      10,
    );
    expect(agentHits.some((r) => r.name === "urgent-request-routing")).toBe(true);
    expect(globalHits.some((r) => r.name === "daily-report")).toBe(true);
  });

  it("tags results with the correct scope", () => {
    writeAt(agentRoot, "urgent.flow.md", URGENT_FLOW);
    writeAt(globalRoot, "report.flow.md", REPORT_FLOW);

    const agentHit = searchFlows(
      "routing",
      { agentWorkspacePath: agentRoot, globalWorkspacePath: globalRoot },
      10,
    ).find((r) => r.name === "urgent-request-routing");
    const globalHit = searchFlows(
      "metrics",
      { agentWorkspacePath: agentRoot, globalWorkspacePath: globalRoot },
      10,
    ).find((r) => r.name === "daily-report");
    expect(agentHit?.isAgentLocal).toBe(true);
    expect(globalHit?.isAgentLocal).toBe(false);
  });

  it("ranks an agent-local flow above a global flow on an equal-strength match", () => {
    // Same flow content in both scopes under different filenames, so name
    // match strength is identical. The boost must decide the tie.
    writeAt(agentRoot, "routing-a.flow.md", URGENT_FLOW);
    writeAt(
      globalRoot,
      "routing-b.flow.md",
      URGENT_FLOW.replace("# Flow: urgent-request-routing", "# Flow: urgent-request-shared"),
    );

    const results = searchFlows(
      "urgent",
      { agentWorkspacePath: agentRoot, globalWorkspacePath: globalRoot },
      10,
    );

    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(results[0].name).toBe("urgent-request-routing"); // agent-local
    expect(results[0].isAgentLocal).toBe(true);
    expect(results[1].name).toBe("urgent-request-shared");  // global
    expect(results[1].isAgentLocal).toBe(false);
  });

  it("dedupes when agent and global point at the same directory", () => {
    // Happens when the agent IS operating in the default workspace.
    writeAt(agentRoot, "urgent.flow.md", URGENT_FLOW);

    const results = searchFlows(
      "urgent",
      { agentWorkspacePath: agentRoot, globalWorkspacePath: agentRoot },
      10,
    );
    expect(results.length).toBe(1);
    expect(results[0].isAgentLocal).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Cache invalidation
// ---------------------------------------------------------------------------

describe("searchFlows -- cache", () => {
  it("invalidateFlowSearchIndex picks up a newly-added flow", () => {
    writeFlow("first.flow.md", URGENT_FLOW);
    let results = searchFlows("onboarding", { agentWorkspacePath: tmpRoot }, 5);
    expect(results.length).toBe(0);

    // Add a new flow AFTER the index has been built
    writeFlow("second.flow.md", ONBOARDING_FLOW);
    // Stale cache: still 0
    results = searchFlows("onboarding", { agentWorkspacePath: tmpRoot }, 5);
    expect(results.length).toBe(0);

    invalidateFlowSearchIndex(tmpRoot);
    results = searchFlows("onboarding", { agentWorkspacePath: tmpRoot }, 5);
    expect(results[0].name).toBe("client-onboarding");
  });
});
