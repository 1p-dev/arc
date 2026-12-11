import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onArcChanged, type ArcChangedPayload } from "../../arc-live/events.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { readArcDivisionName } from "../../sessions/arc-division-names.js";
import type { ArcTeamFields } from "../../sessions/arc-team.js";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";
import { getDefaultConfig, getEffectiveToolsConfig, type AgentRoleHint } from "../prompt-config/config.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createDivisionRenameTool, DIVISION_RENAME_TOOL_NAME } from "./division-rename-tool.js";
import { TOOLS_ANY_ACTIVE } from "./policy/agent-tool-groups.js";
import { toolSummaryLine } from "./policy/tools-load.js";
import { tableSummaryFor } from "./registry/tool-summaries.js";
import { getToolset } from "./registry/toolsets.js";

const mockTree = vi.hoisted(() => ({
  rows: new Map<string, ArcTeamFields>(),
  leads: new Map<string, string>(),
}));

vi.mock("../../sessions/arc-team-store.js", () => ({
  readArcTeamEntryFromStore: (key: string) => mockTree.rows.get(key),
  findArcTeamLeadInTree: ({ team }: { sessionKey: string; team: string }) => mockTree.leads.get(team) ?? null,
}));

vi.mock("../../sessions/session-subtree.js", () => ({
  MAX_SUBTREE_DEPTH: 16,
  isSessionAncestor: ({ ancestorKey, sessionKey }: { ancestorKey: string; sessionKey: string }) => {
    let cursor = mockTree.rows.get(sessionKey)?.reportsTo ?? mockTree.rows.get(sessionKey)?.spawnedBy ?? null;
    const seen = new Set<string>([sessionKey]);
    while (cursor && !seen.has(cursor)) {
      if (cursor === ancestorKey) {
        return true;
      }
      seen.add(cursor);
      const row = mockTree.rows.get(cursor);
      cursor = row?.reportsTo ?? row?.spawnedBy ?? null;
    }
    return false;
  },
  listEverySessionBelow: function* ({ sessionKey }: { sessionKey: string }) {
    const nodes: Array<{ key: string; division?: string; divisionsLed?: string[] }> = [];
    for (const [key, row] of mockTree.rows) {
      if (key === sessionKey) {
        continue;
      }
      nodes.push({
        key,
        ...(row.arcTeam ? { division: row.arcTeam } : {}),
        ...(row.arcTeamsLed?.length ? { divisionsLed: row.arcTeamsLed } : {}),
      });
    }
    if (nodes.length > 0) {
      yield nodes;
    }
  },
}));

const ROOT = "agent:main:main";
const ABOVE_MGR = "agent:arc-manager:subagent:top-mgr";
const LEAD = "agent:local-lead:subagent:platform-lead";
const CO_MGR = "agent:local-lead:subagent:platform-co";
const WORKER = "agent:coder:subagent:w1";
const SIBLING_MGR = "agent:ops-manager:subagent:ops-lead";
const DIVISION = "example-division-0a1b2c3d4e5f";
const OTHER_DIV = "arc-000000000000";

let tempDir = "";

function seedArc(): void {
  mockTree.rows.clear();
  mockTree.leads.clear();
  mockTree.rows.set(ROOT, {});
  mockTree.rows.set(ABOVE_MGR, {
    spawnedBy: ROOT,
    role: "manager",
    arcTeam: "arc-000000000000",
    arcTeamsLed: ["arc-000000000000"],
  });
  mockTree.rows.set(LEAD, { spawnedBy: ABOVE_MGR, role: "manager", arcTeam: DIVISION, arcTeamsLed: [DIVISION] });
  mockTree.rows.set(CO_MGR, { spawnedBy: ABOVE_MGR, role: "manager", arcTeam: DIVISION });
  mockTree.rows.set(WORKER, { spawnedBy: LEAD, role: "worker", arcTeam: DIVISION });
  mockTree.rows.set(SIBLING_MGR, { spawnedBy: ROOT, role: "manager", arcTeam: OTHER_DIV, arcTeamsLed: [OTHER_DIV] });
  mockTree.leads.set("arc-000000000000", ABOVE_MGR);
  mockTree.leads.set(DIVISION, LEAD);
  mockTree.leads.set(OTHER_DIV, SIBLING_MGR);
}

function insideTool(sessionKey: string, runId = `run-${sessionKey}`, passedOn = false) {
  holdRunTurnOrigin(runId, { origin: "operator", passedOn }, sessionKey);
  return createDivisionRenameTool({
    sessionKey,
    sandboxed: false,
    runId,
    senderIsOwner: true,
  });
}

function detailsOf(result: { details?: unknown }): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "division-rename-tool-"));
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  clearConfirmTokensForTest();
  resetRunTurnOriginsForTest();
  seedArc();
});

afterEach(() => {
  clearConfirmTokensForTest();
  resetRunTurnOriginsForTest();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("division_rename tool", () => {
  it("lets main, a manager above the division, the division lead and a co-manager set and clear its display name", async () => {
    const events: ArcChangedPayload[] = [];
    const off = onArcChanged((event) => events.push(event));
    try {
      // Main sets it
      const r1 = detailsOf(await insideTool(ROOT).execute("c1", { arcDivision: DIVISION, name: "Platform" }));
      expect(r1).toMatchObject({
        status: "renamed",
        divisionId: DIVISION,
        rootKey: ROOT,
        displayName: "Platform",
        effectiveName: "Platform",
        previousDisplayName: null,
      });
      expect(readArcDivisionName(ROOT, DIVISION)).toBe("Platform");

      // Manager above updates it
      const r2 = detailsOf(await insideTool(ABOVE_MGR).execute("c2", { arcDivision: DIVISION, name: "Core Platform" }));
      expect(r2).toMatchObject({ status: "renamed", displayName: "Core Platform", previousDisplayName: "Platform" });

      // Division lead updates it on a passed-on inside turn (woken by an operator turn)
      const r3 = detailsOf(
        await insideTool(LEAD, "run-lead-passed", true).execute("c3", { arcDivision: DIVISION, name: "Local Platform" }),
      );
      expect(r3).toMatchObject({
        status: "renamed",
        displayName: "Local Platform",
        previousDisplayName: "Core Platform",
      });

      // Co-manager clears it with empty string
      const r4 = detailsOf(await insideTool(CO_MGR).execute("c4", { arcDivision: DIVISION, name: "" }));
      expect(r4).toMatchObject({
        status: "cleared",
        divisionId: DIVISION,
        displayName: null,
        effectiveName: "G1 Local",
        previousDisplayName: "Local Platform",
      });
      expect(readArcDivisionName(ROOT, DIVISION)).toBeNull();
      expect(events.filter((e) => e.what === "division" && e.reason === "renamed")).toHaveLength(4);
    } finally {
      off();
    }
  });

  it("refuses workers, unrelated branch managers, and sandboxed, cross-instance, shared-chat, harness, unverified, or outside turns", async () => {
    expect(
      detailsOf(await insideTool(WORKER).execute("w1", { arcDivision: DIVISION, name: "Platform" })),
    ).toMatchObject({
      status: "not_manager",
    });
    expect(
      detailsOf(await insideTool(SIBLING_MGR).execute("s1", { arcDivision: DIVISION, name: "Platform" })),
    ).toMatchObject({
      status: "not_below",
    });

    const sandboxed = createDivisionRenameTool({ sessionKey: ROOT, sandboxed: true, runId: "r-sbx" });
    expect(detailsOf(await sandboxed.execute("sbx", { arcDivision: DIVISION, name: "Platform" }))).toMatchObject({
      status: "forbidden",
    });

    holdRunTurnOrigin("r-missing-sbx", { origin: "operator", passedOn: false }, ROOT);
    const unknownSandbox = createDivisionRenameTool({ sessionKey: ROOT, runId: "r-missing-sbx" });
    expect(detailsOf(await unknownSandbox.execute("nosbx", { arcDivision: DIVISION, name: "Platform" }))).toMatchObject(
      {
        status: "forbidden",
      },
    );

    const noRun = createDivisionRenameTool({ sessionKey: ROOT, sandboxed: false });
    expect(detailsOf(await noRun.execute("norun", { arcDivision: DIVISION, name: "Platform" }))).toMatchObject({
      status: "forbidden",
    });

    const crossInstanceKey = "agent:main:a2a:peer-1";
    holdRunTurnOrigin("r-a2a", { origin: "operator", passedOn: false }, crossInstanceKey);
    const crossInstance = createDivisionRenameTool({
      sessionKey: crossInstanceKey,
      sandboxed: false,
      runId: "r-a2a",
    });
    expect(detailsOf(await crossInstance.execute("a2a", { arcDivision: DIVISION, name: "Platform" }))).toMatchObject({
      status: "forbidden",
    });

    const groupKey = "agent:main:telegram:group:-100123456";
    holdRunTurnOrigin("r-group", { origin: "operator", passedOn: false }, groupKey);
    const groupChat = createDivisionRenameTool({ sessionKey: groupKey, sandboxed: false, runId: "r-group" });
    expect(detailsOf(await groupChat.execute("grp", { arcDivision: DIVISION, name: "Platform" }))).toMatchObject({
      status: "forbidden",
    });

    const harnessKey = "agent:agy-pc:acp:11111111-1111-1111-1111-111111111111";
    holdRunTurnOrigin("r-acp", { origin: "operator", passedOn: false }, harnessKey);
    const harness = createDivisionRenameTool({ sessionKey: harnessKey, sandboxed: false, runId: "r-acp" });
    expect(detailsOf(await harness.execute("acp", { arcDivision: DIVISION, name: "Platform" }))).toMatchObject({
      status: "forbidden",
    });

    for (const [id, origin] of [
      ["r-contact", { origin: "contact" as const, passedOn: false }],
      ["r-hook", { origin: "hook" as const, passedOn: false }],
      ["r-phone", { origin: "phone" as const, passedOn: false }],
      ["r-door-default", { origin: "operator" as const, passedOn: false, doorDefault: true }],
      ["r-unreadable", { origin: "operator" as const, passedOn: false, unreadable: true }],
      ["r-unverified", { origin: "operator" as const, passedOn: true, unverifiedReason: "no-turn-start" as const }],
    ] as const) {
      holdRunTurnOrigin(id, origin, ROOT);
      const tool = createDivisionRenameTool({ sessionKey: ROOT, sandboxed: false, runId: id });
      expect(detailsOf(await tool.execute(id, { arcDivision: DIVISION, name: "Platform" }))).toMatchObject({
        status: "forbidden",
      });
    }
    expect(readArcDivisionName(ROOT, DIVISION)).toBeNull();
  });

  it("asks for a one-time confirm before naming a division id that no live session in the arc holds yet", async () => {
    const tool = insideTool(ROOT, "run-confirm");
    const unplaced = "arc-000000000000";

    const first = detailsOf(await tool.execute("u1", { arcDivision: unplaced, name: "Company" }));
    expect(first.status).toBe("confirm_required");
    expect(typeof first.message).toBe("string");
    const confirmCode = /confirm:\s*"([^"]+)"/.exec(String(first.message))?.[1];
    expect(confirmCode).toBeTruthy();
    expect(readArcDivisionName(ROOT, unplaced)).toBeNull();

    const confirmed = detailsOf(
      await tool.execute("u2", {
        arcDivision: unplaced,
        name: "Company",
        confirm: confirmCode,
        reason: "Naming leadless Company division from ARC.md",
      }),
    );
    expect(confirmed).toMatchObject({
      status: "renamed",
      divisionId: unplaced,
      displayName: "Company",
      effectiveName: "Company",
    });
    expect(readArcDivisionName(ROOT, unplaced)).toBe("Company");
  });

  it("accepts arcTeam as an alias for arcDivision via prepareArguments", () => {
    const tool = insideTool(ROOT);
    const prepare = tool.prepareArguments as (args: unknown) => Record<string, unknown>;
    expect(prepare({ arcTeam: DIVISION, name: "Platform" })).toEqual({ arcDivision: DIVISION, name: "Platform" });
  });
});

describe("division_rename's place in the arc toolset and load message", () => {
  it("sits last in the arc toolset, is loadable by active agents, and has a concise load summary line", () => {
    const arc = getToolset("arc")?.tools ?? [];
    expect(arc.at(-1)).toBe(DIVISION_RENAME_TOOL_NAME);
    expect(TOOLS_ANY_ACTIVE).toContain(DIVISION_RENAME_TOOL_NAME);
    expect(tableSummaryFor(DIVISION_RENAME_TOOL_NAME)).toContain("display name");

    const tool = insideTool(ROOT);
    const loadLine = toolSummaryLine(tool.description);
    expect(loadLine).toBe("Set or clear a division's display name on the arc map without changing its id.");
    expect(loadLine).not.toContain("truncated");
  });

  it.each<AgentRoleHint>(["main", "coordinator", "worker", "engram", "passthrough", "sandbox"])(
    "is neither force-loaded nor hinted for a %s agent",
    (role) => {
      const tools = getEffectiveToolsConfig(getDefaultConfig(role), role, role === "sandbox");
      expect(tools.forceLoaded).not.toContain(DIVISION_RENAME_TOOL_NAME);
      expect(tools.hinted).not.toContain(DIVISION_RENAME_TOOL_NAME);
    },
  );
});
