/**
 * Two Antigravity sign-ins on one paired computer, the account's own home and `agy2-home`, are two accounts at
 * a start. A rest or a quota hold on one never refuses the other, and the account an existing no-home coder has used
 * (`google-antigravity:<nodeId>`, its rest and its cached quota) still serves it exactly as before.
 *
 * Real `auth-profiles.json`, `1p.db` and the quota cache, through `readOwnSignInAccountFacts` and the route that calls it.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgyUsageJson } from "../../../extensions/google-antigravity/antigravity-quota.js";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { machineSignInAnchorEmail, recordMachineSignIn } from "../../agents/harnesses/machine-sign-in-account.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { markRestoredMachineSignIns } from "../../backup/apply-instance.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { writeHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import {
  resetMachineQuotaCacheForTests,
  setCachedMachineQuotaEntry,
} from "../../gateway/harness-pool/machine-quota-store.js";
import { bindSignInIdentityRecheck } from "../../gateway/harness-pool/sign-in-identity-recheck.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import type { AcpRuntime } from "../runtime/types.js";
import { checkOwnSignInAccount, type HarnessEndpointDeps, routeHarnessSession } from "./harness-endpoint.js";
import { readOwnSignInAccountFacts } from "./harness-endpoint.runtime.js";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "./harness-turn-origin.js";
import { IDENTITY_CHANGED_FOR_OTHERS, type OwnSignInChat, ownSignInAccountRefusal } from "./own-sign-in-account.js";
import { checkOwnSignInRestart } from "./own-sign-in-restart.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([googleAntigravityPlugin]);

const NODE = "node-homes-01";
const MACHINE = "studio-box";
const HOME = "agy2-home";
const DEFAULT_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const HOME_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER, HOME);
const NOW = Date.parse("2026-12-14T22:00:00Z");
const UNTIL = NOW + 60 * 60_000;
const SESSION = "agent:agy-code:acp:66666666-6666-4666-8666-666666666666";

/** agy's usage answer with Gemini's 5-hour window at 2% left: below the default 3% hold. */
const LOW_GEMINI = parseAgyUsageJson(
  JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.55,
                reset_time: "2026-12-20T08:39:45Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.02,
                reset_time: "2026-12-15T00:45:16Z",
              },
            ],
          },
        ],
      },
    },
  }),
)!;

const signedIn = (home?: string) => ({
  type: "machine",
  provider: GOOGLE_ANTIGRAVITY_PROVIDER,
  nodeId: NODE,
  ...(home ? { home } : {}),
  status: "signed-in",
  statusAt: NOW - 60_000,
});

let stateDir = "";
let agentDir = "";
const saved: Record<string, string | undefined> = {};

function writeStore(params: { profiles: Record<string, unknown>; resting?: string[] }) {
  fs.mkdirSync(agentDir, { recursive: true });
  const usageStats = Object.fromEntries((params.resting ?? []).map((id) => [id, { usageCooldownUntil: UNTIL }]));
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({ version: 1, profiles: params.profiles, usageStats }),
    "utf8",
  );
  clearRuntimeAuthProfileStoreSnapshots();
}

function cacheLow(target: string | { nodeId: string; home?: string }) {
  setCachedMachineQuotaEntry("antigravity", target, {
    status: "ok",
    observedAt: NOW - 60_000,
    readAt: NOW - 60_000,
    nextRefreshAt: NOW + 4 * 60_000,
    groups: LOW_GEMINI,
  });
}

const facts = (home?: string) =>
  readOwnSignInAccountFacts({
    harness: "antigravity",
    machine: MACHINE,
    ...(home ? { home } : {}),
    now: NOW,
    pinnedModel: "antigravity/gemini-4-neon",
  });

async function refusal(home?: string): Promise<string | undefined> {
  const read = await facts(home);
  return read ? ownSignInAccountRefusal({ harness: "Antigravity CLI", facts: read, now: NOW }) : "no facts";
}

/** A resume (the runtime opening again on its stored session) through the same route, as the manager runs it. */
function resume(params: { signInHome?: string; startedAs?: string } = {}) {
  return routeHarnessSession({
    cfg: {} as PlayerOneConfig,
    sessionKey: SESSION,
    agent: "antigravity",
    runtime: { routesThroughEndpoint: () => false } as unknown as AcpRuntime,
    deps: {
      routingAccount: vi.fn(async (): Promise<"routes"> => "routes"),
      wasRouted: vi.fn(async () => false),
      servedModels: vi.fn(async () => {
        throw new Error("never asked");
      }),
      ensureKey: vi.fn(async () => true),
      endKey: vi.fn(async () => {}),
      ownSignInAccount: readOwnSignInAccountFacts,
      turnIsOperator: () => true,
      now: () => NOW,
    } satisfies HarnessEndpointDeps,
    resuming: true,
    machine: MACHINE,
    ...(params.signInHome ? { signInHome: params.signInHome } : {}),
    ...(params.startedAs ? { startedAs: params.startedAs } : {}),
  });
}

/** The start route as the control plane runs it, reading the real account through `readOwnSignInAccountFacts`. */
function start(signInHome?: string) {
  const deps = {
    routingAccount: vi.fn(async (): Promise<"routes"> => "routes"),
    wasRouted: vi.fn(async () => false),
    servedModels: vi.fn(async () => {
      throw new Error("never asked");
    }),
    ensureKey: vi.fn(async () => true),
    endKey: vi.fn(async () => {}),
    ownSignInAccount: readOwnSignInAccountFacts,
    // The operator's own turn: refusals name the account in full (`who an identity refusal names` covers the others).
    turnIsOperator: () => true,
    now: () => NOW,
  } satisfies HarnessEndpointDeps;
  return routeHarnessSession({
    cfg: {} as PlayerOneConfig,
    sessionKey: SESSION,
    agent: "antigravity",
    runtime: { routesThroughEndpoint: () => false } as unknown as AcpRuntime,
    deps,
    starting: true,
    machine: MACHINE,
    ...(signInHome ? { signInHome } : {}),
  });
}

beforeEach(async () => {
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_AGENT_DIR"]) {
    saved[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1215-own-sign-in-homes-"));
  agentDir = path.join(stateDir, "agents", "default", "agent");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  clearRuntimeAuthProfileStoreSnapshots();
  const provenance = { createdBy: "test", createdAt: NOW, updatedBy: "test", updatedAt: NOW };
  await changeMachine(MACHINE, () => ({
    write: { name: MACHINE, kind: "sidekick", nodeId: NODE, setup: [], notes: "", provenance },
    result: undefined,
  }));
});

afterEach(() => {
  resetMachineQuotaCacheForTests();
  resetHarnessSessionKeysForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("two Antigravity sign-ins on one computer at a start", () => {
  it("names each home's own account and the computer with its home", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn(), [HOME_ID]: signedIn(HOME) } });
    expect(await facts()).toMatchObject({ profileId: DEFAULT_ID, computerName: MACHINE });
    expect(await facts(HOME)).toMatchObject({
      profileId: `google-antigravity:${NODE}~${HOME}`,
      computerName: `${MACHINE} (~/${HOME})`,
    });
  });

  it("names each by the operator's name for it, else its email, and a sign-in alone on its computer by neither", async () => {
    const mail = "workshop@example.test"; // pii-ok
    const labelled = { ...signedIn(), email: mail, metadata: { displayName: "Deliveries" } };
    const byEmail = { ...signedIn(HOME), email: mail };
    writeStore({ profiles: { [DEFAULT_ID]: labelled, [HOME_ID]: byEmail }, resting: [DEFAULT_ID] });
    expect((await facts())?.namedSignIn).toBe(`"Deliveries" on ${MACHINE}`);
    expect((await facts(HOME))?.namedSignIn).toBe(`"${mail}" on ${MACHINE}`);
    await expect(start()).rejects.toThrow(
      `its Google Antigravity account "Deliveries" on ${MACHINE} is at its limit until`,
    );
    // Not the operator's own turn: the computer and its folder, never the name.
    expect(await refusal()).toContain(`its Google Antigravity account on ${MACHINE} is at its limit until`);

    cacheLow({ nodeId: NODE, home: HOME });
    const hold = (await facts(HOME))?.quotaHold;
    expect(hold?.namedMessage).toContain(`the Gemini 5-hour quota of "${mail}" on ${MACHINE} has 2% left`);
    expect(hold?.message).not.toContain(mail);

    writeStore({ profiles: { [DEFAULT_ID]: labelled }, resting: [DEFAULT_ID] });
    expect(await facts()).not.toHaveProperty("namedSignIn");
    await expect(start()).rejects.toThrow(`its Google Antigravity account on ${MACHINE} is at its limit until`);
  });

  it("a resting default account refuses a default-home start, never the home's", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn(), [HOME_ID]: signedIn(HOME) }, resting: [DEFAULT_ID] });
    expect(await refusal()).toContain(`its Google Antigravity account on ${MACHINE} is at its limit until`);
    expect(await refusal(HOME)).toBeUndefined();
    expect((await facts(HOME))?.account).toEqual({ status: "signed-in", parked: false });
    await expect(start()).rejects.toThrow(/is at its limit until/u);
    expect(await start(HOME)).toBe(false);
  });

  it("a resting home account refuses the home's start, never the default home's", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn(), [HOME_ID]: signedIn(HOME) }, resting: [HOME_ID] });
    expect(await refusal(HOME)).toContain(
      `its Google Antigravity account on ${MACHINE} (~/${HOME}) is at its limit until`,
    );
    expect(await refusal()).toBeUndefined();
    await expect(start(HOME)).rejects.toThrow(/is at its limit until/u);
    expect(await start()).toBe(false);
  });

  it("a quota hold cached for the home holds only the home", async () => {
    writeStore({ profiles: {} });
    cacheLow({ nodeId: NODE, home: HOME });
    expect((await facts(HOME))?.quotaHold?.message).toContain(
      `Gemini 5-hour quota on ${MACHINE} (~/${HOME}) has 2% left`,
    );
    expect((await facts())?.quotaHold).toBeUndefined();
    await expect(start(HOME)).rejects.toThrow(/Gemini 5-hour quota on .* has 2% left/u);
    expect(await start()).toBe(false);
  });

  it("a quota hold cached for the default home holds only the default home", async () => {
    writeStore({ profiles: {} });
    cacheLow({ nodeId: NODE });
    expect((await facts())?.quotaHold?.message).toContain(`Gemini 5-hour quota on ${MACHINE} has 2% left`);
    expect((await facts(HOME))?.quotaHold).toBeUndefined();
    expect(await start(HOME)).toBe(false);
  });
});

describe("an existing no-home Antigravity coder", () => {
  it("keeps its old account id, and its rest still refuses it as before", async () => {
    writeStore({ profiles: { [`google-antigravity:${NODE}`]: signedIn() }, resting: [`google-antigravity:${NODE}`] });
    const read = await facts();
    expect(read).toMatchObject({
      profileId: `google-antigravity:${NODE}`,
      computerName: MACHINE,
      account: { status: "signed-in", parked: false, restingUntil: UNTIL },
    });
    await expect(start()).rejects.toThrow(
      `Antigravity CLI was not started: its Google Antigravity account on ${MACHINE} is at its limit until ${new Date(UNTIL).toISOString()}`,
    );
  });

  it("is held by a quota cached under its bare node id, as before homes", async () => {
    writeStore({ profiles: { [`google-antigravity:${NODE}`]: signedIn() } });
    cacheLow(NODE);
    const read = await facts();
    expect(read?.account).toEqual({ status: "signed-in", parked: false });
    expect(read?.quotaHold?.message).toContain(`Gemini 5-hour quota on ${MACHINE} has 2% left`);
    await expect(start()).rejects.toThrow(/Gemini 5-hour quota on .* has 2% left/u);
    // The bare node id's cache is the default home's only.
    expect((await facts(HOME))?.quotaHold).toBeUndefined();
  });
});

describe("a start and a resume while Antigravity's stored settings can't be read", () => {
  const put = (json: string) =>
    openRoutingStoreHandle()
      ?.db.prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES ('harnessPool:antigravity', ?)")
      .run(json);
  const DAMAGED =
    "Antigravity CLI was not started: Antigravity CLI's saved settings are damaged, so Arc can't tell whether this sign-in was taken out of its account list. The operator can reset these settings on Admin, Harnesses.";

  it("refuses both when they are damaged, for a sign-in with an account and for one with none yet", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn() } });
    expect(await start()).toBe(false);
    expect(await resume()).toBe(false);
    for (const json of ["{broken-json", `{"accounts":[],"out":"${DEFAULT_ID}"}`]) {
      put(json);
      await expect(start()).rejects.toThrow(DAMAGED);
      await expect(resume()).rejects.toThrow(DAMAGED);
      await expect(start(HOME)).rejects.toThrow(DAMAGED);
    }
  });

  it("goes by the sign-ins taken out when only the pool is damaged", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn(), [HOME_ID]: signedIn(HOME) } });
    put(JSON.stringify({ accounts: [], out: [DEFAULT_ID], poolId: 7 }));
    await expect(start()).rejects.toThrow(/was taken out of Antigravity CLI's account list/u);
    expect(await start(HOME)).toBe(false);
  });

  it("says to try again, and nothing of a reset, while the store can't be read", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn() } });
    const file = path.join(stateDir, "not-a-store.db");
    fs.writeFileSync(file, "not a database", "utf8");
    setRoutingDbPathForTests(file);
    const error = await start().catch((thrown: unknown) => thrown as Error);
    expect(String(error)).toContain("Arc can't read Antigravity CLI's settings right now");
    expect(String(error)).toContain("Try again in a moment. If this keeps happening, restart Arc.");
    expect(String(error)).not.toContain("reset");
  });
});

describe("a sign-in taken out of Antigravity's list", () => {
  const TAKEN_OUT = /was taken out of Antigravity CLI's account list/u;
  const restart = (home?: string) =>
    checkOwnSignInRestart({
      sessionKey: SESSION,
      harness: "antigravity",
      computer: { name: MACHINE, nodeId: NODE, reach: "computer", ...(home ? { home } : {}) },
      prompted: false,
    });
  beforeEach(() => writeHarnessPoolRecord("antigravity", { accounts: [], out: [DEFAULT_ID] }));

  it("is refused at a start and a resume when Arc has no account for it, and another sign-in is not", async () => {
    writeStore({ profiles: {} });
    await expect(start()).rejects.toThrow(TAKEN_OUT);
    await expect(resume()).rejects.toThrow(TAKEN_OUT);
    expect(await start(HOME)).toBe(false);
  });

  it("is refused when the accounts can't be read", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn() } });
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), "{broken-json", "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    await expect(start()).rejects.toThrow(TAKEN_OUT);
    await expect(resume()).rejects.toThrow(TAKEN_OUT);
  });

  it("starts no process for a session kept between turns, whose other sign-in starts one", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn(), [HOME_ID]: signedIn(HOME) } });
    await expect(restart()).rejects.toThrow(TAKEN_OUT);
    await expect(restart(HOME)).resolves.toBeUndefined();
  });
});

describe("two sign-ins of one account (the same email a probe saw)", () => {
  const seen = (email: string, home?: string) => ({ ...signedIn(home), metadata: { seenEmail: email } });
  const toldOnly = (email: string, home?: string) => ({
    ...signedIn(home),
    email,
    metadata: { emailTold: "1" },
  });

  it("share the account's rest: the default home resting refuses the home's start too", async () => {
    writeStore({
      profiles: { [DEFAULT_ID]: seen("coder@example.test"), [HOME_ID]: seen("CODER@example.test", HOME) }, // pii-ok
      resting: [DEFAULT_ID],
    });
    expect((await facts(HOME))?.account?.restingUntil).toBe(UNTIL);
    await expect(start(HOME)).rejects.toThrow(/is at its limit until/u);
  });

  it("share the account's quota: a low read of one holds the other", async () => {
    writeStore({
      profiles: { [DEFAULT_ID]: seen("coder@example.test"), [HOME_ID]: seen("coder@example.test", HOME) }, // pii-ok
    });
    cacheLow({ nodeId: NODE });
    expect((await facts(HOME))?.quotaHold?.message).toMatch(/Gemini 5-hour quota on .* has 2% left/u);
    await expect(start(HOME)).rejects.toThrow(/Gemini 5-hour quota on .* has 2% left/u);
  });

  it("stay apart when their seen emails differ", async () => {
    writeStore({
      profiles: { [DEFAULT_ID]: seen("one@example.test"), [HOME_ID]: seen("two@example.test", HOME) }, // pii-ok
      resting: [DEFAULT_ID],
    });
    cacheLow({ nodeId: NODE });
    expect(await refusal(HOME)).toBeUndefined();
    expect(await start(HOME)).toBe(false);
  });

  it("never match on a told email: two homes told the same address stay apart", async () => {
    writeStore({
      profiles: { [DEFAULT_ID]: toldOnly("coder@example.test"), [HOME_ID]: toldOnly("coder@example.test", HOME) }, // pii-ok
      resting: [DEFAULT_ID],
    });
    cacheLow({ nodeId: NODE });
    expect(await refusal(HOME)).toBeUndefined();
  });
});

describe("the sign-in's identity at a start and a resume", () => {
  const EXPECTED = "frank-coder@example.test"; // pii-ok
  const SEEN = "someone-else@example.test"; // pii-ok
  const anchored = (meta: Record<string, string> = {}) => ({
    ...signedIn(),
    email: EXPECTED,
    metadata: { identityAnchored: "1", ...meta },
  });

  it("refuses a start and a resume while a probe saw another account, naming both", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: anchored({ seenEmail: SEEN, identityDriftAt: String(NOW - 1) }) } });
    await expect(start()).rejects.toThrow(
      new RegExp(`expected to be ${EXPECTED}, but ${SEEN} is signed in there now`, "u"),
    );
    await expect(resume({ startedAs: EXPECTED })).rejects.toThrow(
      /Arc gives no access to a different account .* now signed in on Accounts & Pools \(or/u,
    );
  });

  it("does not refuse an older account marked for checking: today's state is no change", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: anchored({ seenEmail: EXPECTED, identityCheck: "1" }) } });
    expect(await start()).toBe(false);
  });

  describe("after a restore, the start reads the sign-in itself", () => {
    /** The start route with a stand-in probe that, like the real one, records what it saw through the real writer. */
    function startProbing(answer: { seen: string } | "unreachable") {
      const recheckIdentity = vi.fn(async (target: { nodeId: string; home?: string }) => {
        if (answer === "unreachable") {
          return "unreachable" as const;
        }
        await recordMachineSignIn({
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          nodeId: target.nodeId,
          now: NOW,
          change: { kind: "probed", email: answer.seen },
        });
        clearRuntimeAuthProfileStoreSnapshots();
        return "checked" as const;
      });
      const run = routeHarnessSession({
        cfg: {} as PlayerOneConfig,
        sessionKey: SESSION,
        agent: "antigravity",
        runtime: { routesThroughEndpoint: () => false } as unknown as AcpRuntime,
        deps: {
          routingAccount: vi.fn(async (): Promise<"routes"> => "routes"),
          wasRouted: vi.fn(async () => false),
          servedModels: vi.fn(async () => {
            throw new Error("never asked");
          }),
          ensureKey: vi.fn(async () => true),
          endKey: vi.fn(async () => {}),
          ownSignInAccount: async (params) => await readOwnSignInAccountFacts({ ...params, recheckIdentity }),
          // The operator's own turn: the drift names both accounts (`who an identity refusal names` covers others).
          turnIsOperator: () => true,
          now: () => NOW,
        } satisfies HarnessEndpointDeps,
        starting: true,
        machine: MACHINE,
      });
      return { run, recheckIdentity };
    }

    it("goes on when the account signed in is the expected one, and the mark goes", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: anchored({ identityRecheckDue: "1" }) } });
      const { run, recheckIdentity } = startProbing({ seen: EXPECTED });
      expect(await run).toBe(false);
      expect(recheckIdentity).toHaveBeenCalledTimes(1);
      expect(recheckIdentity).toHaveBeenCalledWith(expect.objectContaining({ nodeId: NODE, machineName: MACHINE }));
      expect((await facts())?.account).not.toHaveProperty("identityRecheckFailed");
    });

    it("refuses as a drift when another account is signed in there", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: anchored({ identityRecheckDue: "1" }) } });
      await expect(startProbing({ seen: SEEN }).run).rejects.toThrow(
        new RegExp(`expected to be ${EXPECTED}, but ${SEEN} is signed in there now`, "u"),
      );
    });

    it("refuses, to be tried again, when the computer cannot be read", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: anchored({ identityRecheckDue: "1" }) } });
      await expect(startProbing("unreachable").run).rejects.toThrow(
        /couldn't check this account's sign-in.*Try again/u,
      );
    });
  });

  it("refuses to resume a chat started on another account after the operator confirmed a new one", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: anchored({ seenEmail: EXPECTED }) } });
    await expect(resume({ startedAs: SEEN })).rejects.toThrow(
      new RegExp(`this chat was started on ${SEEN}.*start a new session`, "u"),
    );
    expect(await resume({ startedAs: EXPECTED.toUpperCase() })).toBe(false);
    // A chat recorded before the anchor came resumes as before.
    expect(await resume()).toBe(false);
  });

  it.each([
    ["an older account's first probe takes", { emailTold: "1" }, [{ kind: "probed", email: EXPECTED }]],
    [
      "the operator confirms",
      { emailTold: "1", identityAnchored: "1" },
      [{ kind: "probed", email: EXPECTED }, { kind: "confirmed" }],
    ],
  ] as const)("resumes a chat started on a told email once %s the one seen", async (_name, metadata, changes) => {
    writeStore({ profiles: { [DEFAULT_ID]: { ...signedIn(), email: SEEN, metadata } } });
    const startedAs = machineSignInAnchorEmail({ harness: "antigravity", nodeId: NODE });
    expect(startedAs).toBeUndefined();
    for (const change of changes) {
      await recordMachineSignIn({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change });
      clearRuntimeAuthProfileStoreSnapshots();
    }
    // A chat started from now on records the email the computer showed.
    expect(machineSignInAnchorEmail({ harness: "antigravity", nodeId: NODE })).toBe(EXPECTED);
    expect(await resume(startedAs ? { startedAs } : {})).toBe(false);
  });

  it("keeps the quota hold for starts only: a chat under way resumes", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: anchored({ seenEmail: EXPECTED }) } });
    cacheLow({ nodeId: NODE });
    await expect(start()).rejects.toThrow(/Gemini 5-hour quota on .* has 2% left/u);
    expect(await resume({ startedAs: EXPECTED })).toBe(false);
  });

  it("leaves a resume on a resting account to the runtime's own check, while a new start on it is refused", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: anchored() }, resting: [DEFAULT_ID] });
    expect(await resume({ startedAs: EXPECTED })).toBe(false);
    await expect(start()).rejects.toThrow(/is at its limit until/u);
  });

  it("still refuses a resume on a parked account", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: anchored() } });
    const file = path.join(agentDir, "auth-profiles.json");
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(
      file,
      JSON.stringify({ ...stored, operatorDisabled: { [DEFAULT_ID]: { setAt: NOW - 1 } } }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
    await expect(resume({ startedAs: EXPECTED })).rejects.toThrow(/turned off on Accounts & Pools/u);
  });
});

describe("a chat under way whose sign-in was made again on the computer", () => {
  const OLD = "one@example.test"; // pii-ok
  const NEW = "two@example.test"; // pii-ok
  const BEFORE = { startedAt: NOW - 60_000 };
  const NO_ANSWER = /couldn't check which account is signed in there now/u;
  const NO_RECORD = /the chat has no record of the one it ran on/u;
  const seen = (email: string) => ({ ...signedIn(), email, metadata: { identityAnchored: "1", seenEmail: email } });
  let onComputer: string | undefined;
  let unbind = () => {};
  /** The status read on the computer, recording what it saw through the real writer. */
  const read = vi.fn(async () => {
    if (!onComputer) {
      return "unreachable" as const;
    }
    await record({ kind: "probed", email: onComputer }, NOW + 1);
    return "checked" as const;
  });
  async function record(change: Parameters<typeof recordMachineSignIn>[0]["change"], now = NOW) {
    await recordMachineSignIn({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now, change });
    clearRuntimeAuthProfileStoreSnapshots();
  }
  /** The check before its process starts again, with the real facts and the real refusal. */
  const goOn = (chat: OwnSignInChat, more: { startedAs?: string; signInChanged?: true } = {}) =>
    checkOwnSignInAccount({
      cfg: {} as PlayerOneConfig,
      sessionKey: SESSION,
      agent: "antigravity",
      machine: MACHINE,
      nodeId: NODE,
      chat,
      ...more,
      deps: { ownSignInAccount: readOwnSignInAccountFacts, turnIsOperator: () => true, now: () => NOW },
    });

  beforeEach(() => {
    read.mockClear();
    onComputer = undefined;
    unbind = bindSignInIdentityRecheck(read);
  });
  afterEach(() => unbind());

  describe.each([
    ["from Arc", { kind: "signed-in-again" }],
    ["as setup was told", { kind: "told", status: "signed-in" }],
  ] as const)("%s", (_how, change) => {
    it("goes on when the computer shows the same account, read once", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: seen(OLD) } });
      await record(change);
      onComputer = OLD;
      await expect(goOn(BEFORE, { startedAs: OLD })).resolves.toBeUndefined();
      await expect(goOn(BEFORE)).resolves.toBeUndefined();
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("is refused when the computer shows another account", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: seen(OLD) } });
      await record(change);
      onComputer = NEW;
      await expect(goOn(BEFORE, { startedAs: OLD })).rejects.toThrow(
        new RegExp(`expected to be ${OLD}, but ${NEW} is signed in there now`, "u"),
      );
    });

    it("is refused, to be tried again, while the computer gives no answer", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: seen(OLD) } });
      await record(change);
      await expect(goOn(BEFORE, { startedAs: OLD })).rejects.toThrow(NO_ANSWER);
      onComputer = OLD;
      await expect(goOn(BEFORE, { startedAs: OLD })).resolves.toBeUndefined();
    });

    it("is refused with no record of its account when none had been seen there, and a later chat is not", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: signedIn() } });
      await record(change);
      onComputer = NEW;
      await expect(goOn(BEFORE)).rejects.toThrow(NO_RECORD);
      await expect(goOn({})).rejects.toThrow(NO_RECORD);
      await expect(goOn({ startedAt: NOW + 5 })).resolves.toBeUndefined();
    });
  });

  describe("a new chat after that", () => {
    it("reads who it is first: it starts on the same account, and not on another or with no answer", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: seen(OLD) } });
      await record({ kind: "signed-in-again" });
      await expect(start()).rejects.toThrow(/couldn't check this account's sign-in.*Try again/u);
      onComputer = NEW;
      await expect(start()).rejects.toThrow(new RegExp(`expected to be ${OLD}, but ${NEW} is signed in there`, "u"));

      writeStore({ profiles: { [DEFAULT_ID]: seen(OLD) } });
      await record({ kind: "signed-in-again" });
      onComputer = OLD;
      read.mockClear();
      expect(await start()).toBe(false);
      expect(await start()).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("starts unread where no status read has seen an account before", async () => {
      writeStore({ profiles: { [DEFAULT_ID]: signedIn() } });
      await record({ kind: "signed-in-again" });
      expect(await start()).toBe(false);
      expect(read).not.toHaveBeenCalled();
    });
  });

  it("is refused with no record of its account once the operator confirmed another one", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: seen(OLD) } });
    await record({ kind: "probed", email: NEW });
    await record({ kind: "confirmed" });
    await expect(goOn(BEFORE)).rejects.toThrow(NO_RECORD);
    await expect(goOn(BEFORE, { startedAs: OLD })).rejects.toThrow(/start a new session/u);
    await expect(goOn({ startedAt: NOW + 5 }, { startedAs: NEW })).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it("reads who is signed in whatever is stored when the change came while its process ran", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: seen(OLD) } });
    await expect(goOn(BEFORE, { startedAs: OLD, signInChanged: true })).rejects.toThrow(NO_ANSWER);
    onComputer = NEW;
    // The check the runtime itself makes before it starts a process: no operator's turn, so no address is named.
    await expect(
      checkOwnSignInRestart({
        sessionKey: SESSION,
        harness: "antigravity",
        computer: { name: MACHINE, nodeId: NODE, reach: "computer" },
        prompted: false,
        signInChanged: true,
      }),
    ).rejects.toThrow(IDENTITY_CHANGED_FOR_OTHERS);
  });

  it("marks the refusal as known when the sign-in changed and its account facts can't be read", async () => {
    await expect(
      checkOwnSignInAccount({
        cfg: {} as PlayerOneConfig,
        sessionKey: SESSION,
        agent: "antigravity",
        machine: MACHINE,
        nodeId: NODE,
        chat: BEFORE,
        signInChanged: true,
        deps: { ownSignInAccount: async () => undefined, turnIsOperator: () => true, now: () => NOW },
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      knownRefusal: true,
      message: expect.stringMatching(/its sign-in changed there, and Arc couldn't read the account/u),
    });
  });
});

describe("an account from a backup made before the identity check", () => {
  const TOLD = "frank-coder@example.test"; // pii-ok
  const OTHER = "someone-else@example.test"; // pii-ok
  /** A record as an older build wrote it: an email, no identity anchor; then restored here. */
  const restoredOld = () =>
    (
      markRestoredMachineSignIns({
        profiles: { [DEFAULT_ID]: { ...signedIn(), email: TOLD, metadata: { emailTold: "1" } } },
      }) as { profiles: Record<string, unknown> }
    ).profiles[DEFAULT_ID] as Record<string, unknown>;

  function startProbing(seen: string) {
    return routeHarnessSession({
      cfg: {} as PlayerOneConfig,
      sessionKey: SESSION,
      agent: "antigravity",
      runtime: { routesThroughEndpoint: () => false } as unknown as AcpRuntime,
      deps: {
        routingAccount: vi.fn(async (): Promise<"routes"> => "routes"),
        wasRouted: vi.fn(async () => false),
        servedModels: vi.fn(async () => {
          throw new Error("never asked");
        }),
        ensureKey: vi.fn(async () => true),
        endKey: vi.fn(async () => {}),
        turnIsOperator: () => true,
        ownSignInAccount: async (params) =>
          await readOwnSignInAccountFacts({
            ...params,
            recheckIdentity: async (target) => {
              await recordMachineSignIn({
                provider: GOOGLE_ANTIGRAVITY_PROVIDER,
                nodeId: target.nodeId,
                now: NOW,
                change: { kind: "probed", email: seen },
              });
              clearRuntimeAuthProfileStoreSnapshots();
              return "checked";
            },
          }),
        now: () => NOW,
      } satisfies HarnessEndpointDeps,
      starting: true,
      machine: MACHINE,
    });
  }

  it("refuses another account found after the restore as a drift, and adopts nothing", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: restoredOld() } });
    await expect(startProbing(OTHER)).rejects.toThrow(new RegExp(`expected to be ${TOLD}, but ${OTHER}`, "u"));
    const facts = await readOwnSignInAccountFacts({
      harness: "antigravity",
      machine: MACHINE,
      now: NOW,
      recheckIdentity: async () => "checked",
    });
    expect(facts?.account?.expectedEmail).toBe(TOLD);
  });

  it("starts when the same account is signed in", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: restoredOld() } });
    expect(await startProbing(TOLD)).toBe(false);
  });
});

describe("who an identity refusal names the accounts to", () => {
  const EXPECTED = "frank-coder@example.test"; // pii-ok
  const SEEN = "someone-else@example.test"; // pii-ok
  const drifted = () => ({
    ...signedIn(),
    email: EXPECTED,
    metadata: { identityAnchored: "1", seenEmail: SEEN, identityDriftAt: String(NOW - 1) },
  });
  /** The start route with the turn read through the real reader (`operator-turn-slot.ts`, bound by the turn module). */
  function startIn(turn: TurnOrigin) {
    const release = holdHarnessTurnOrigin({ sessionKey: SESSION, runId: "run-1", origin: turn });
    return routeHarnessSession({
      cfg: {} as PlayerOneConfig,
      sessionKey: SESSION,
      agent: "antigravity",
      runtime: { routesThroughEndpoint: () => false } as unknown as AcpRuntime,
      deps: {
        routingAccount: vi.fn(async (): Promise<"routes"> => "routes"),
        wasRouted: vi.fn(async () => false),
        servedModels: vi.fn(async () => {
          throw new Error("never asked");
        }),
        ensureKey: vi.fn(async () => true),
        endKey: vi.fn(async () => {}),
        ownSignInAccount: readOwnSignInAccountFacts,
        now: () => NOW,
      } satisfies HarnessEndpointDeps,
      starting: true,
      machine: MACHINE,
    }).finally(release);
  }

  afterEach(() => resetHarnessTurnOriginsForTests());

  it("names both accounts and the computer to the operator's own turn, without the account's id", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: drifted() } });
    const error = await startIn({ origin: "operator", passedOn: false }).catch((err: unknown) => err as Error);
    expect(String((error as Error).message)).toContain(`on ${MACHINE} is expected to be ${EXPECTED}, but ${SEEN}`);
    expect(String((error as Error).message)).not.toContain(DEFAULT_ID);
  });

  // A turn another agent sends carries the origin of the turn that sent it, passed on (`turnProvenanceStamp`).
  it.each<[string, TurnOrigin]>([
    ["another agent's turn on the operator's work", { origin: "operator", passedOn: true }],
    ["another agent's turn on an outside sender's work", { origin: "api", passedOn: true }],
    ["an outside sender's turn", { origin: "api", passedOn: false }],
  ])("tells %s only that the account changed", async (_name, turn) => {
    writeStore({ profiles: { [DEFAULT_ID]: drifted() } });
    const error = await startIn(turn).catch((err: unknown) => err as Error);
    expect(String((error as Error).message)).toContain(IDENTITY_CHANGED_FOR_OTHERS);
    for (const secret of [EXPECTED, SEEN, DEFAULT_ID]) {
      expect(String((error as Error).message)).not.toContain(secret);
    }
  });
});
