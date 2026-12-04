import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { HarnessContextFill, SessionEntry } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";

/**
 * The memory nudge's R3 (Websites `arc/work/memory-nudge/plan.md`, step B): a lead's `teammate` send that starts a
 * turn on its coder while the coder carries more than about 200k tokens is told a new piece of work does better on a
 * fresh coder. Advice only: the send is accepted as before. Read through the real send path and a session store on
 * disk, with the fill the harness client writes on the row (`acp/harness-client/context-fill.ts`).
 */

const hoisted = vi.hoisted(() => ({
  outlook: undefined as unknown,
  logs: [] as string[],
}));

vi.mock("../../acp/harness-steer.js", () => ({ harnessDeliveryOutlook: async () => hoisted.outlook }));
vi.mock("../harness-permissions/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harness-permissions/index.js")>()),
  harnessTargetRefusal: async () => undefined,
}));
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "harness-nudge" ? { ...logger, info: (line: string) => void hoisted.logs.push(line) } : logger;
    },
  };
});

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

const LEAD = "agent:main:subagent:arc-lead";
const OTHER = "agent:main:subagent:ops-lead";
const CODER = "agent:claude:acp:6f1c2d3e-0000-4000-8000-000000000002";

let tempRoot = "";
let previousStateDir: string | undefined;

const config = {
  agents: { list: [{ id: "main", default: true }, { id: "claude" }] },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

function writeStore(stateDir: string, agentId: string, rows: Record<string, Partial<SessionEntry>>): void {
  const dir = path.join(stateDir, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows));
}

function seed(fill: HarnessContextFill | undefined): void {
  const stateDir = path.join(tempRoot, "state");
  writeStore(stateDir, "main", {
    [LEAD]: { sessionId: "s-lead", updatedAt: 1 },
    [OTHER]: { sessionId: "s-other", updatedAt: 1 },
  });
  writeStore(stateDir, "claude", {
    [CODER]: {
      sessionId: "s-coder",
      updatedAt: 1,
      spawnedBy: LEAD,
      acp: {
        backend: "acpx",
        agent: "claude",
        runtimeSessionName: "s-coder",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      ...(fill ? { harnessContextFill: fill } : {}),
    },
  });
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-reuse-advice-")));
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
  hoisted.outlook = undefined;
  hoisted.logs = [];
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

async function sendFrom(sender: string): Promise<Record<string, unknown>> {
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
  const answer = (await run({ action: "send", sessionKey: CODER, message: "a new piece of work" })) as {
    details?: Record<string, unknown>;
  };
  return answer.details ?? {};
}

const HEAVY: HarnessContextFill = { used: 612_400, size: 1_000_000, at: 1, turns: 7 };

describe("R3: a lead's send that starts a turn on a coder carrying a large context", () => {
  it("the fixture is what the gateway reads: the coder's row with its fill and its lead", () => {
    seed(HEAVY);
    expect(loadSessionEntry(CODER).entry).toMatchObject({ spawnedBy: LEAD, harnessContextFill: HEAVY });
  });

  it("an idle coder over the threshold: the answer advises a fresh coder, and the send is accepted", async () => {
    seed(HEAVY);

    const answer = await sendFrom(LEAD);

    expect(answer.status).toBe("accepted");
    expect(answer.harnessReuseAdvice).toBe(
      "This coder carries 612k. A new piece of work does better on a fresh coder; a follow-up on this coder's own work still goes to this coder.",
    );
    expect(hoisted.logs).toEqual([
      expect.stringMatching(/^evt=harness-nudge rule=R3 session=\S+ used=612400 size=1000000$/u),
    ]);
    expect(hoisted.logs.join("\n")).not.toContain("a new piece of work");
  });

  it("a coder that is working and takes the send as a turn of its own (queued): advised too", async () => {
    seed(HEAVY);
    hoisted.outlook = "own-turn";

    expect((await sendFrom(LEAD)).harnessReuseAdvice).toEqual(expect.stringContaining("612k"));
  });

  it("a send that joins the running or the coming turn is a follow-up: no advice", async () => {
    seed(HEAVY);
    for (const outlook of ["joins-turn", "next-turn"]) {
      hoisted.outlook = outlook;
      expect(await sendFrom(LEAD)).not.toHaveProperty("harnessReuseAdvice");
    }
    expect(hoisted.logs).toEqual([]);
  });

  it("at or below the threshold: no advice", async () => {
    seed({ ...HEAVY, used: 200_000 });

    expect(await sendFrom(LEAD)).not.toHaveProperty("harnessReuseAdvice");
    expect(hoisted.logs).toEqual([]);
  });

  it("a coder with no fill recorded: no advice", async () => {
    seed(undefined);

    expect(await sendFrom(LEAD)).not.toHaveProperty("harnessReuseAdvice");
  });

  it("a sender that is not the coder's lead: no advice", async () => {
    seed(HEAVY);

    expect(await sendFrom(OTHER)).not.toHaveProperty("harnessReuseAdvice");
  });
});
