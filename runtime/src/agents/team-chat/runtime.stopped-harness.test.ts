import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { MAX_HALTED_INPUTS, type HaltedInput } from "../halted-inputs.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";

/**
 * A-1125-49 (25 Nov 2026): the Ops lead's send to a halted coding-harness session (an acp row) came back plain
 * "accepted", and the woken turn died. Read here through the real `loadSessionEntry` from a session store on disk, as
 * the gateway reads it, with a halted acp row: the sender is told the session is stopped, whether its message was
 * kept, and who resumes it. A unit fixture, never a live session.
 */

vi.mock("../../acp/harness-steer.js", () => ({ harnessDeliveryOutlook: () => undefined }));
// Who may drive a harness at all is its own guard's (`harness-permissions/drive.ts`), tested there.
vi.mock("../harness-permissions/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harness-permissions/index.js")>()),
  harnessTargetRefusal: async () => undefined,
}));

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

const OPS = "agent:main:subagent:ops-lead";
const LEAD = "agent:main:subagent:arc-lead";
const HALTED = "agent:gemini:acp:6f1c2d3e-0000-4000-8000-000000000001";

let tempRoot = "";
let previousStateDir: string | undefined;

const config = {
  agents: { list: [{ id: "main", default: true }, { id: "gemini" }] },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

function writeStore(stateDir: string, agentId: string, rows: Record<string, Partial<SessionEntry>>): void {
  const dir = path.join(stateDir, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows));
}

function seed(haltedInputs: HaltedInput[] = []): void {
  const stateDir = path.join(tempRoot, "state");
  writeStore(stateDir, "main", {
    [OPS]: { sessionId: "s-ops", updatedAt: 1 },
    [LEAD]: { sessionId: "s-lead", updatedAt: 1 },
  });
  writeStore(stateDir, "gemini", {
    [HALTED]: {
      sessionId: "s-halted",
      updatedAt: 1,
      spawnedBy: LEAD,
      // The metadata the ACP runtime writes on a harness's chat, without which it is no chat to send to.
      acp: {
        backend: "acpx",
        agent: "gemini",
        runtimeSessionName: "s-halted",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      haltedAt: 1_764_000_000_000,
      haltedBy: LEAD,
      ...(haltedInputs.length > 0 ? { haltedInputs } : {}),
    },
  });
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stopped-harness-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setTeamChatDbPathForTests(path.join(tempRoot, "team-chat.db"));
  clearConfigCache();
  await writeConfigFile({
    ...config,
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
  } as PlayerOneConfig);
  clearConfigCache();
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  __testing.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function sendFrom(sender: string, message = "status?"): Promise<Record<string, unknown>> {
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const run = createAgentChatRuntime(
    {
      agentSessionKey: sender,
      config,
      callGateway: vi.fn(async () => {
        throw new Error("no gateway in this test");
      }) as never,
      loadSessionEntry: loadSessionEntry as never,
    },
    {
      deliverSessionInput: deliver,
      arcTeams: { read: () => undefined, write: vi.fn(async () => true), findLead: vi.fn(() => null) },
    },
  );
  const answer = (await run({ action: "send", sessionKey: HALTED, message })) as {
    details?: Record<string, unknown>;
  };
  return answer.details ?? {};
}

describe("a send to a halted coding-harness session, read from the store on disk", () => {
  it("the fixture is what the gateway reads: an acp row with a halt on it", () => {
    seed();
    expect(loadSessionEntry(HALTED).entry).toMatchObject({ haltedAt: 1_764_000_000_000, spawnedBy: LEAD });
  });

  it("tells a sender who cannot resume it that it is stopped, that its message is kept, and who resumes it", async () => {
    seed();

    const answer = await sendFrom(OPS);

    expect(answer).toMatchObject({ status: "accepted", sessionStopped: true, messageKept: true });
    expect(answer.sessionStoppedNote).toEqual(expect.stringContaining("your message is kept, and it wakes nothing"));
    expect(answer.sessionStoppedNote).toEqual(expect.stringContaining(`A message from its lead (${LEAD})`));
  });

  it("says nothing more to its lead, whose message resumes it", async () => {
    seed();

    expect(await sendFrom(LEAD)).not.toHaveProperty("sessionStopped");
  });

  it("tells the sender its message was not kept when the row already holds as many as it keeps", async () => {
    seed(
      Array.from({ length: MAX_HALTED_INPUTS }, (_, i) => ({
        idempotencyKey: `held-${i}`,
        queuedAt: i,
        from: OPS,
        preview: `message ${i}`,
        input: { text: `message ${i}` },
        afterHalt: true as const,
      })),
    );

    const answer = await sendFrom(OPS);

    expect(answer).toMatchObject({ sessionStopped: true, messageKept: false });
    expect(answer.sessionStoppedNote).toEqual(expect.stringContaining("your message was not kept"));
  });
});
