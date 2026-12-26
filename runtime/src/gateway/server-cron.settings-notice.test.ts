/**
 * The owner's notice of a job refused because its agent's settings cannot be read, through the gateway's own scheduler
 * wiring, session lane and transcript writer: a card in the owner's chat, with no agent turn, while the database that
 * holds the settings cannot be opened. The doubles are the config, the chat's session row and the turn queue.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({ loadConfig: vi.fn(), loadSessionEntry: vi.fn(), runJob: vi.fn() }));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: doubles.loadConfig,
}));
vi.mock("./session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.lookup.js")>()),
  loadSessionEntry: doubles.loadSessionEntry,
}));
vi.mock("../cron/isolated-agent.js", () => ({ runCronIsolatedAgentTurn: doubles.runJob }));

import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import type { CliDeps } from "../cli/deps.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSessionTranscriptHeader } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { buildGatewayCronService } from "./server-cron.js";

const OWNER_CHAT = "agent:main:main";
const TASK_CHAT = "agent:main:aa:the-tasks-chat";

describe("the owner's notice of a job whose agent's settings cannot be read", () => {
  let dir = "";
  let transcript = "";
  let taskTranscript = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-settings-notice-"));
    vi.stubEnv("PLAYER_ONE_SKIP_CRON", "");
    const makeChat = (sessionId: string) => {
      const file = path.join(dir, `${sessionId}.jsonl`);
      fs.writeFileSync(file, `${JSON.stringify(createSessionTranscriptHeader({ sessionId }))}\n`);
      return { sessionId, sessionFile: file };
    };
    const chats: Record<string, ReturnType<typeof makeChat>> = {
      [OWNER_CHAT]: makeChat("session-owner-chat"),
      [TASK_CHAT]: makeChat("session-task-chat"),
    };
    transcript = chats[OWNER_CHAT].sessionFile;
    taskTranscript = chats[TASK_CHAT].sessionFile;
    fs.mkdirSync(path.join(dir, "not-a-database"));
    setPlayerOneDbPathForTests(path.join(dir, "not-a-database"));
    doubles.loadSessionEntry.mockImplementation((key: string) => ({
      cfg: {},
      storePath: path.join(dir, "sessions.json"),
      entry: chats[key],
      canonicalKey: key,
    }));
  });

  afterEach(() => {
    clearGatewaySessionInputRuntime();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const invoices = {
    name: "Send invoices",
    enabled: true,
    schedule: { kind: "at" as const, at: new Date(1).toISOString() },
    sessionTarget: "isolated" as const,
    wakeMode: "now" as const,
    payload: { kind: "agentTurn" as const, message: "send the invoices" },
    delivery: { mode: "none" as const },
  };
  const daily = { ...invoices, schedule: { kind: "every" as const, everyMs: 86_400_000 } };

  function gatewayCron(cronConfig: Record<string, unknown> = {}) {
    const cfg = {
      session: { mainKey: "main" },
      cron: { store: path.join(dir, "cron.json"), ...cronConfig },
    } as PlayerOneConfig;
    doubles.loadConfig.mockReturnValue(cfg);
    return buildGatewayCronService({ cfg, deps: {} as CliDeps, broadcast: () => {} }).cron;
  }

  /** A turn that holds a chat until `end`, which also waits for every write queued behind it. */
  function holdChat(sessionKey: string) {
    let finish = () => {};
    const turn = enqueueCommandInLane(
      resolveSessionLane(sessionKey),
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    return async () => {
      finish();
      await turn;
      await enqueueCommandInLane(resolveSessionLane(sessionKey), async () => {});
    };
  }

  const cardsIn = (file: string) =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.includes("scheduled-task-alert"));
  const cards = () => cardsIn(transcript);

  it("is written once when a turn holds the chat over several tries", async () => {
    const cron = gatewayCron();
    const endTurn = holdChat(OWNER_CHAT);
    try {
      const job = await cron.add(invoices);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await cron.run(job.id, "force");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(cron.getJob(job.id)?.state.settingsUnreadableCount).toBe(3);
      expect(cards()).toEqual([]);
      await endTurn();
      expect(cards()).toHaveLength(1);
    } finally {
      await endTurn();
      cron.stop();
    }
  });

  it("is written into their chat with the reason, and starts no turn", async () => {
    const deliver = vi.fn();
    setGatewaySessionInputRuntime({ deliver } as never);
    const cron = gatewayCron();
    try {
      const job = await cron.add(invoices);
      await cron.run(job.id, "due");
      await vi.waitFor(() => expect(cron.getJob(job.id)?.state.ownerIncidentNotifiedAt).toBe(1));

      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toContain("could not read the settings of the agent it runs on");
      expect(cards()[0]).toContain('"settingsUnreadable":true');
      expect(deliver).not.toHaveBeenCalled();
      expect(doubles.runJob).not.toHaveBeenCalled();
      expect(cron.getJob(job.id)?.enabled).toBe(true);
    } finally {
      cron.stop();
    }
  });

  type Cron = ReturnType<typeof gatewayCron>;

  // What happens to the job while a turn holds the chat, and what the card, written after it, may then say.
  it.each([
    ["a one-time job Arc tries again", invoices, {}, async () => {}, "scheduled", "Arc tries it again by itself"],
    ["a repeating job Arc tries again", daily, {}, async () => {}, "scheduled", "Arc tries it again by itself"],
    [
      "a job switched off before the card is written",
      daily,
      {},
      async (cron: Cron, id: string) => void (await cron.update(id, { enabled: false })),
      "switched-off",
      "The task is switched off",
    ],
    [
      "a job that was off when it was run by hand",
      { ...daily, enabled: false },
      {},
      async () => {},
      "switched-off",
      "The task is switched off",
    ],
    [
      "a job that is on while the scheduler is off",
      daily,
      { enabled: false },
      async () => {},
      "scheduler-off",
      "Scheduled tasks are switched off on this Arc",
    ],
    [
      "a scheduler that stopped meanwhile",
      daily,
      {},
      async (cron: Cron) => cron.stop(),
      "unknown",
      "do not promise it",
    ],
  ])("says of another try only what holds as it is written: %s", async (_, spec, config, meanwhile, retry, words) => {
    const cron = gatewayCron(config);
    const endTurn = holdChat(OWNER_CHAT);
    try {
      const job = await cron.add(spec);
      await cron.run(job.id, "force");
      await meanwhile(cron, job.id);
      await endTurn();
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toContain(`"settingsRetry":"${retry}"`);
      expect(cards()[0]).toContain(words);
    } finally {
      await endTurn();
      cron.stop();
    }
  });

  const runs = async (cron: Cron, id: string) => {
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    doubles.runJob.mockResolvedValue({ status: "ok", summary: "sent" });
    await cron.run(id, "force");
    expect(doubles.runJob).toHaveBeenCalledTimes(1);
  };

  it.each([
    ["a one-time job has run", invoices, runs],
    ["a repeating job has run", daily, runs],
    ["the job was removed", daily, async (cron: Cron, id: string) => void (await cron.remove(id))],
  ])("is not written, in this chat or another, once %s", async (_, spec, meanwhile) => {
    const cron = gatewayCron();
    const endTurn = holdChat(TASK_CHAT);
    try {
      const job = await cron.add({ ...spec, sessionKey: TASK_CHAT });
      await cron.run(job.id, "force");
      await meanwhile(cron, job.id);
      await endTurn();
      await enqueueCommandInLane(resolveSessionLane(OWNER_CHAT), async () => {});
      expect(cardsIn(taskTranscript)).toEqual([]);
      expect(cards()).toEqual([]);
    } finally {
      await endTurn();
      cron.stop();
    }
  });
});
