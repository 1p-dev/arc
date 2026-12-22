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
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  resetMachineQuotaCacheForTests,
  setCachedMachineQuotaEntry,
} from "../../gateway/harness-pool/machine-quota-store.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntime } from "../runtime/types.js";
import { type HarnessEndpointDeps, routeHarnessSession } from "./harness-endpoint.js";
import { readOwnSignInAccountFacts } from "./harness-endpoint.runtime.js";
import { ownSignInAccountRefusal } from "./own-sign-in-account.js";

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

  it("a resting default account refuses a default-home start, never the home's", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn(), [HOME_ID]: signedIn(HOME) }, resting: [DEFAULT_ID] });
    expect(await refusal()).toContain(
      `its Google Antigravity account on ${MACHINE} (${DEFAULT_ID}) is at its limit until`,
    );
    expect(await refusal(HOME)).toBeUndefined();
    expect((await facts(HOME))?.account).toEqual({ status: "signed-in", parked: false, removed: false });
    await expect(start()).rejects.toThrow(/is at its limit until/u);
    expect(await start(HOME)).toBe(false);
  });

  it("a resting home account refuses the home's start, never the default home's", async () => {
    writeStore({ profiles: { [DEFAULT_ID]: signedIn(), [HOME_ID]: signedIn(HOME) }, resting: [HOME_ID] });
    expect(await refusal(HOME)).toContain(
      `its Google Antigravity account on ${MACHINE} (~/${HOME}) (${HOME_ID}) is at its limit until`,
    );
    expect(await refusal()).toBeUndefined();
    await expect(start(HOME)).rejects.toThrow(/is at its limit until/u);
    expect(await start()).toBe(false);
  });

  it("a quota hold cached for the home holds only the home", async () => {
    writeStore({ profiles: {} });
    cacheLow({ nodeId: NODE, home: HOME });
    expect((await facts(HOME))?.quotaHold?.message).toContain(`Gemini 5-hour quota is at 2% on ${MACHINE} (~/${HOME})`);
    expect((await facts())?.quotaHold).toBeUndefined();
    await expect(start(HOME)).rejects.toThrow(/Gemini 5-hour quota is at 2%/u);
    expect(await start()).toBe(false);
  });

  it("a quota hold cached for the default home holds only the default home", async () => {
    writeStore({ profiles: {} });
    cacheLow({ nodeId: NODE });
    expect((await facts())?.quotaHold?.message).toContain(`Gemini 5-hour quota is at 2% on ${MACHINE}, resets at`);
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
      account: { status: "signed-in", parked: false, removed: false, restingUntil: UNTIL },
    });
    await expect(start()).rejects.toThrow(
      `Antigravity CLI was not started: its Google Antigravity account on ${MACHINE} (google-antigravity:${NODE}) is at its limit until ${new Date(UNTIL).toISOString()}`,
    );
  });

  it("is held by a quota cached under its bare node id, as before homes", async () => {
    writeStore({ profiles: { [`google-antigravity:${NODE}`]: signedIn() } });
    cacheLow(NODE);
    const read = await facts();
    expect(read?.account).toEqual({ status: "signed-in", parked: false, removed: false });
    expect(read?.quotaHold?.message).toContain(`Gemini 5-hour quota is at 2% on ${MACHINE}, resets at`);
    await expect(start()).rejects.toThrow(/Gemini 5-hour quota is at 2%/u);
    // The bare node id's cache is the default home's only.
    expect((await facts(HOME))?.quotaHold).toBeUndefined();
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
    expect((await facts(HOME))?.quotaHold?.message).toContain("Gemini 5-hour quota is at 2%");
    await expect(start(HOME)).rejects.toThrow(/Gemini 5-hour quota is at 2%/u);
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
