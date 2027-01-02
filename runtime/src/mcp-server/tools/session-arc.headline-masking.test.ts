/**
 * A coding harness's journal headline on the Player One MCP (`session-arc.ts`): the line is read by other sessions
 * and their models, so a stored secret's VALUE in it (a secret with no shape a pattern would catch) is masked, as the
 * note's is, before it is written. The fixtures are `session-arc.test.ts`'s, trimmed to the journal.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "../../acp/control-plane/harness-turn-origin.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { setJournalDbPathForTests } from "../../journal/database.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { HarnessSessionPrincipal } from "../harness-session/credential.js";
import { harnessSessionActor } from "../session-actor.js";
import { runMcpSessionTool } from "../tool-runner.js";

// A stored secret with no shape to catch: only its exact value gives it away.
const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere

const arc = vi.hoisted(() => {
  const main = "agent:main:main";
  const manager = "agent:main:subagent:build-manager";
  const harness = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
  const division = "div-ab12";
  const rows: Record<string, Record<string, unknown>> = {
    [main]: { sessionId: "s-main", label: "main" },
    [manager]: {
      sessionId: "s-manager",
      label: "build-manager",
      spawnedBy: main,
      role: "manager",
      arcTeamsLed: [division],
    },
    [harness]: { sessionId: "s-harness", label: "lc-harness", spawnedBy: manager, role: "worker", arcTeam: division },
  };
  return { manager, harness, rows };
});
const { manager: MANAGER, harness: HARNESS } = arc;

vi.mock("../harness-session/standing.js", () => ({
  readHarnessSessionStanding: () => ({ ok: true, displayName: "lc-harness" }),
}));
vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => {
    const canonicalKey = sessionKey.trim().toLowerCase();
    return { canonicalKey, entry: arc.rows[canonicalKey] };
  },
}));
vi.mock("../../sessions/arc-team-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/arc-team-store.js")>()),
  readArcTeamEntryFromStore: (sessionKey: string) => arc.rows[sessionKey.trim().toLowerCase()] ?? null,
}));
// The Vault's maskable values, stood in for: the one stored secret.
vi.mock("../../agents/tool-result-mask/secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tool-result-mask/secrets.js")>()),
  maskableSecrets: async () => [{ value: STORED }],
}));

const { SESSION_JOURNAL_TOOL } = await import("./session-arc.js");

const session: HarnessSessionPrincipal = {
  credentialId: "hs_test",
  sessionKey: HARNESS,
  agentId: "claude",
  starterSessionKey: MANAGER,
  agent: "claude",
};

let scratch = "";
let releaseOwnerTurn: (() => void) | undefined;

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-session-arc-headline-"));
  setJournalDbPathForTests(path.join(scratch, "journal.db"));
  setSessionsDbPathForTests(path.join(scratch, "sessions.db"));
});

afterAll(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  setJournalDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  resetHarnessTurnOriginsForTests();
  releaseOwnerTurn = holdHarnessTurnOrigin({
    sessionKey: HARNESS,
    runId: "run-session-arc-headline-owner",
    origin: { origin: "operator", passedOn: false },
  });
  setPlayerOneDbPathForTests(path.join(scratch, `1p-${Date.now()}-${Math.random()}.db`));
});

afterEach(() => {
  releaseOwnerTurn?.();
  releaseOwnerTurn = undefined;
  resetHarnessTurnOriginsForTests();
  setPlayerOneDbPathForTests(null);
});

async function call(args: Record<string, unknown>) {
  const parsed = z.object(SESSION_JOURNAL_TOOL.inputSchema).safeParse(args);
  if (!parsed.success) {
    throw new Error(`arguments refused: ${parsed.error.message}`);
  }
  const actor = harnessSessionActor(session);
  return await runMcpSessionTool({ tool: SESSION_JOURNAL_TOOL, actor, args: parsed.data });
}

describe("a harness session's journal headline on the MCP", () => {
  it("is masked of a stored secret's value, beside the note", async () => {
    const written = await call({
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "active",
      taskId: "T-masked",
      note: `Rotating ${STORED} now`,
      headline: `Rotating ${STORED}`,
    });
    expect(written.isError, JSON.stringify(written)).toBeFalsy();

    const read = await call({ action: "read", scope: "tree", taskId: "T-masked" });
    const [entry] = (read.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(entry).toMatchObject({ headline: "Rotating [masked]", note: "Rotating [masked] now" });
    expect(JSON.stringify(read)).not.toContain(STORED);
  });
});
