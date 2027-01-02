import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HaltedInput } from "../agents/halted-inputs.js";
import { RESUMED_INPUT_KEY_PREFIX, setResumedInputDelivery } from "../agents/session-input/resumed-inputs.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { mutateSessionStoreEntry } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { readHarnessLockNote } from "./harness-lock-note.js";

vi.mock("../arc-live/session-announce.js", () => ({ announceSessionRun: () => {} }));
vi.mock("../journal/lifecycle-events.js", () => ({
  lifecycleEndOf: () => null,
  writeLifecycleTaskEvent: async () => {},
}));

const { liftSessionHalt } = await import("../gateway/session-lifecycle-state.js");
const { loadSessionEntry } = await import("../gateway/session-utils.js");

const LEAD = "agent:main:subagent:arc-lead";
const OPS = "agent:main:subagent:ops-lead";
const CODER = "agent:codex:acp:6f1c2d3e-0000-4000-8000-000000000099";

function heldMessage(id: string, text: string): HaltedInput {
  return {
    idempotencyKey: id,
    queuedAt: 9_000,
    from: OPS,
    preview: text,
    input: {
      text,
      inputProvenance: { kind: "inter_session", sourceSessionKey: OPS, sourceTool: "teammate", origin: "operator" },
    },
    afterHalt: true,
  };
}

let tempRoot = "";
let previousStateDir: string | undefined;
let store: ReturnType<typeof createSessionInputQueueStore>;
let unset: (() => void) | undefined;

async function patchCoder(patch: Partial<SessionEntry>): Promise<void> {
  const { storePath, canonicalKey } = loadSessionEntry(CODER);
  await mutateSessionStoreEntry({
    storePath,
    sessionKey: canonicalKey,
    mutate: (entry) => ({ ...(entry as SessionEntry), ...patch }),
  });
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "harness-resumed-note-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  await writeConfigFile({
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "codex" }] },
  } as PlayerOneConfig);
  clearConfigCache();
  for (const [agentId, rows] of Object.entries({
    main: { [LEAD]: { sessionId: "s-lead", updatedAt: 1 }, [OPS]: { sessionId: "s-ops", updatedAt: 1 } },
    codex: {
      [CODER]: {
        sessionId: "s-coder",
        updatedAt: 1,
        spawnedBy: LEAD,
        haltedAt: 5_000,
        haltedBy: LEAD,
      } satisfies Partial<SessionEntry>,
    },
  })) {
    const dir = path.join(stateDir, "agents", agentId, "sessions");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows));
  }
  store = createSessionInputQueueStore(getPlayerOneDb());
  unset = setResumedInputDelivery(async (params) => store.enqueue(params, { now: 10_000 }));
});

afterEach(() => {
  unset?.();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const withResumedNote = (sessionKey: string, prompt: string, clientMessageId?: string) =>
  readHarnessLockNote(sessionKey, clientMessageId ?? true).withNote(prompt);

describe("readHarnessLockNote resumed-messages line", () => {
  it("prepends the singular line after liftSessionHalt drained one held message into the queue", async () => {
    await patchCoder({ haltedInputs: [heldMessage("ops-1", "Secret body from Ops")] });
    expect(await liftSessionHalt({ sessionKey: CODER, from: { sessionKey: LEAD } })).toBe(true);
    // The row has already been drained off the session entry into session_input_queue.
    expect(loadSessionEntry(CODER).entry?.haltedInputs).toBeUndefined();

    const prompt = withResumedNote(CODER, "Go on with the build message.", "lead-msg-1");
    expect(prompt).toBe(
      "[System notice from Arc (held-messages). Not the operator, and not your manager.] " +
        "1 message came in while you were stopped. It follows right after this turn, so don't report it as missing.\n\n" +
        "Go on with the build message.",
    );
    expect(prompt).not.toContain("Secret body");
    expect(prompt).not.toContain(OPS);
  });

  it("prepends the plural line for multiple drained held messages and skips resumed turns themselves", async () => {
    await patchCoder({
      haltedInputs: [heldMessage("ops-1", "First held"), heldMessage("ops-2", "Second held")],
    });
    expect(await liftSessionHalt({ sessionKey: CODER, from: { sessionKey: LEAD } })).toBe(true);

    const resuming = withResumedNote(CODER, "Carry on.", "lead-msg-2");
    expect(resuming).toContain(
      "2 messages came in while you were stopped. They follow right after this turn, so don't report them as missing.",
    );
    expect(resuming.endsWith("\n\nCarry on.")).toBe(true);

    // A resumed message's own turn does not get the note.
    expect(withResumedNote(CODER, "First held", `${RESUMED_INPUT_KEY_PREFIX}${CODER}:ops-1`)).toBe("First held");
  });

  it("counts held messages still on the session row while operator chat.send gates the drain", async () => {
    await patchCoder({
      haltedInputs: [heldMessage("ops-1", "First held"), heldMessage("ops-2", "Second held")],
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const liftPromise = liftSessionHalt({
      sessionKey: CODER,
      from: { operator: true },
      deliverHeldAfter: gate,
    });
    await vi.waitFor(() => expect(loadSessionEntry(CODER).entry?.haltedAt).toBeUndefined());

    const prompt = withResumedNote(CODER, "Go ahead.");
    expect(prompt).toContain(
      "2 messages came in while you were stopped. They follow right after this turn, so don't report them as missing.",
    );

    release();
    await liftPromise;
  });

  it("deduplicates a held message present in both the queue and the session row after a partial drain", async () => {
    const first = heldMessage("ops-1", "First held");
    const second = heldMessage("ops-2", "Second held");
    await patchCoder({ haltedAt: undefined, haltedBy: undefined, haltedInputs: [first, second] });
    store.enqueue(
      {
        sessionKey: CODER,
        idempotencyKey: `${RESUMED_INPUT_KEY_PREFIX}${CODER}:ops-1`,
        input: { kind: "user", text: "First held" },
        steerMode: "defer",
      },
      { now: 10_000 },
    );

    const prompt = withResumedNote(CODER, "Carry on.");
    expect(prompt).toContain("2 messages came in while you were stopped.");
  });

  it("leaves the prompt untouched when the session is still halted or no held messages follow", async () => {
    await patchCoder({ haltedInputs: [heldMessage("ops-1", "Still halted")] });
    expect(withResumedNote(CODER, "Unrelated wake.")).toBe("Unrelated wake.");

    await patchCoder({ haltedAt: undefined, haltedBy: undefined, haltedInputs: undefined });
    expect(withResumedNote(CODER, "Plain turn.")).toBe("Plain turn.");
  });

  it("excludes actively-leased, cooldown-parked, and delivery-issue rows while counting expired leases", async () => {
    const now = Date.now();
    await patchCoder({ haltedAt: undefined, haltedBy: undefined, haltedInputs: undefined });
    const db = getPlayerOneDb();
    const queueRow = (suffix: string) =>
      store.enqueue(
        {
          sessionKey: CODER,
          idempotencyKey: `${RESUMED_INPUT_KEY_PREFIX}${CODER}:${suffix}`,
          input: { kind: "user", text: suffix },
          steerMode: "defer",
        },
        { now },
      );

    // 1 actively-leased resumed row (its own turn is currently running) -> 0 following -> no note.
    const running = queueRow("running");
    db.prepare("UPDATE session_input_queue SET lease_owner = 'gw', lease_expires_at = ? WHERE delivery_id = ?").run(
      now + 60_000,
      running.deliveryId,
    );
    expect(withResumedNote(CODER, "Direct follow-up.")).toBe("Direct follow-up.");

    // 1 running + 1 waiting -> count is 1 (singular).
    queueRow("waiting");
    expect(withResumedNote(CODER, "Direct follow-up.")).toContain(
      "1 message came in while you were stopped. It follows right after this turn, so don't report it as missing.",
    );

    // Expired crash lease (lease_expires_at <= now) is still counted -> count becomes 2.
    const expired = queueRow("expired-lease");
    db.prepare("UPDATE session_input_queue SET lease_owner = 'old-gw', lease_expires_at = ? WHERE delivery_id = ?").run(
      now - 1_000,
      expired.deliveryId,
    );
    expect(withResumedNote(CODER, "Direct follow-up.")).toContain(
      "2 messages came in while you were stopped. They follow right after this turn, so don't report them as missing.",
    );

    // Cooldown-parked (future available_at) and give-up parked (delivery_issue) rows are excluded -> still 2.
    const cooling = queueRow("cooling");
    db.prepare("UPDATE session_input_queue SET cooldown_until = ?, available_at = ? WHERE delivery_id = ?").run(
      now + 60_000,
      now + 60_000,
      cooling.deliveryId,
    );
    const failed = queueRow("failed");
    db.prepare("UPDATE session_input_queue SET delivery_issue = 'gave up' WHERE delivery_id = ?").run(
      failed.deliveryId,
    );
    expect(withResumedNote(CODER, "Direct follow-up.")).toContain("2 messages came in while you were stopped.");
  });
});
