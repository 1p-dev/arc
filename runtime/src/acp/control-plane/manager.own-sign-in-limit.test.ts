import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resetNodeProcessStreamsForTests } from "../../infra/node-process-streams.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntime, AcpRuntimeEnsureInput } from "../runtime/types.js";
import { AcpSessionManager } from "./manager.js";
import { DEFAULT_DEPS } from "./manager.types.js";
import type { OwnSignInAccountFacts } from "./own-sign-in-account.js";

/**
 * What the session manager itself does while an account is at its limit: it refuses a new start, and passes the turns of
 * a chat under way on to the runtime, both on the open process and when it opens again on its stored session (a gateway
 * restart). The runtime here is a stand-in. Arc's own (`harness-client/runtime.ts`) has a check of its own for a resting
 * account, which refuses that chat's turns until the reset; it has none for the quota hold.
 */

const CHAT = "agent:agy-pc:acp:11111111-1111-4111-8111-111111111111";
const NEW_CHAT = "agent:agy-pc:acp:22222222-2222-4222-8222-222222222222";
const COMPUTER = { name: "studio-pc", nodeId: "node-studio" };
const cfg: PlayerOneConfig = {
  acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
};

type Account = NonNullable<OwnSignInAccountFacts["account"]>;
const SIGNED_IN: Account = { status: "signed-in", parked: false };

function createScenario() {
  let limits: Pick<OwnSignInAccountFacts, "account" | "quotaHold"> = { account: SIGNED_IN };
  const sent: string[] = [];
  const rows = new Map<string, Record<string, unknown>>();
  const ensureSession = vi.fn(async (input: AcpRuntimeEnsureInput) => ({
    sessionKey: input.sessionKey,
    backend: "arc",
    runtimeSessionName: `runtime:${input.sessionKey}`,
    backendSessionId: "stored-1",
    agentSessionId: "stored-1",
  }));
  const runtime: AcpRuntime = {
    ensureSession,
    runTurn: async function* (input) {
      sent.push(input.text);
      yield { type: "done" as const };
    },
    getCapabilities: async () => ({ controls: ["session/set_mode", "session/set_config_option", "session/status"] }),
    setMode: async () => {},
    setConfigOption: async () => {},
    getStatus: async () => ({ summary: "status=alive", details: { status: "alive" } }),
    cancel: async () => {},
    close: async () => {},
  };
  const ownSignInAccount = vi.fn(
    async (): Promise<OwnSignInAccountFacts> => ({
      profileId: "google-antigravity:node-studio",
      accountWords: "Google Antigravity account",
      computerName: COMPUTER.name,
      ...limits,
    }),
  );
  /** A manager over the same stored rows: a second one is the gateway after a restart. */
  const manager = () =>
    new AcpSessionManager({
      ...DEFAULT_DEPS,
      isInArc: async () => false,
      loadArcWorkerSkill: async () => undefined,
      listAcpSessions: async () => [],
      readSessionEntry: ({ cfg: readCfg, sessionKey }) => {
        const entry = rows.get(sessionKey);
        return entry
          ? ({
              cfg: readCfg,
              storePath: "",
              sessionKey,
              storeSessionKey: sessionKey,
              entry,
              acp: entry.acp,
            } as never)
          : null;
      },
      upsertSessionMeta: async ({ sessionKey, mutate, sessionTarget }) => {
        const current = rows.get(sessionKey);
        const acp = mutate(current?.acp as never, current as never);
        if (acp === undefined) {
          return (current ?? null) as never;
        }
        const target = sessionTarget ?? current?.sessionTarget;
        const row = {
          sessionId: `sid-${sessionKey}`,
          updatedAt: 1,
          acp,
          ...(target ? { sessionTarget: target } : {}),
        };
        rows.set(sessionKey, row);
        return row as never;
      },
      requireRuntimeBackend: () => ({ id: "arc", runtime }),
      harnessEndpoint: {
        ...DEFAULT_DEPS.harnessEndpoint,
        endKey: async () => {},
        poolAllowed: async () => ({ ok: true }),
        ownSignInAccount,
      },
      harnessSessionStart: async ({ cwd }) => ({
        cwd,
        additionalDirectories: [],
        readOnly: false,
        computer: { ...COMPUTER, reach: "computer" as const },
      }),
      harnessAgentRouting: async () => ({ machine: COMPUTER.name }),
    });
  return {
    manager,
    ensureSession,
    ownSignInAccount,
    sent,
    set: (next: typeof limits) => {
      limits = next;
    },
  };
}

const start = (manager: AcpSessionManager, sessionKey: string) =>
  manager.initializeSession({ cfg, sessionKey, agent: "antigravity", mode: "persistent" });
const turn = (manager: AcpSessionManager, text: string) =>
  manager.runTurn({ cfg, sessionKey: CHAT, text, mode: "prompt", requestId: `r-${text}` });

let tempDir = "";

beforeEach(async () => {
  closePlayerOneDb();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "own-sign-in-limit-"));
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  // A harness agent by its row: an ordinary agent's turns there also ask for the operator's approval of the computer.
  await setAgentHarness({
    ...defaultAgentHarnessRow("agy-pc", "antigravity"),
    machine: COMPUTER.name,
    reach: "computer",
  });
});

afterEach(() => {
  resetHarnessSessionKeysForTests();
  resetNodeProcessStreamsForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("the session manager, for a chat under way while its own sign-in's account is at its limit", () => {
  it.each([
    ["resting", () => ({ account: { ...SIGNED_IN, restingUntil: Date.now() + 3_600_000 } }), /is at its limit until/u],
    [
      "under its quota hold",
      () => ({
        account: SIGNED_IN,
        quotaHold: { message: "Antigravity CLI was not started: quota is at 2%" },
      }),
      /quota is at 2%/u,
    ],
  ])(
    "passes its turns on to the runtime, before and after a restart, on an account %s; a new chat is refused",
    async (_name, atLimit, refusal) => {
      const scenario = createScenario();
      const before = scenario.manager();
      await start(before, CHAT);
      await turn(before, "first");
      scenario.set(atLimit());

      await turn(before, "second");
      expect(scenario.sent.at(-1)).toContain("second");
      expect(scenario.ensureSession).toHaveBeenCalledTimes(1);

      scenario.ownSignInAccount.mockClear();
      const after = scenario.manager();
      await turn(after, "third");
      expect(scenario.sent.at(-1)).toContain("third");
      expect(scenario.ensureSession.mock.calls.at(-1)?.[0].resumeSessionId).toBe("stored-1");
      // The account was read at the resume, so it is the limit that was let by, not the check that was skipped.
      expect(scenario.ownSignInAccount).toHaveBeenCalledTimes(1);

      await expect(start(after, NEW_CHAT)).rejects.toThrow(refusal);
      expect(scenario.ensureSession.mock.calls.some(([input]) => input.sessionKey === NEW_CHAT)).toBe(false);
    },
  );

  it("refuses it after a restart when the account is parked", async () => {
    const scenario = createScenario();
    const before = scenario.manager();
    await start(before, CHAT);
    await turn(before, "first");
    scenario.set({ account: { ...SIGNED_IN, parked: true } });

    await expect(turn(scenario.manager(), "second")).rejects.toThrow(/is turned off on Accounts & Pools/u);
    expect(scenario.sent).toHaveLength(1);
  });
});
