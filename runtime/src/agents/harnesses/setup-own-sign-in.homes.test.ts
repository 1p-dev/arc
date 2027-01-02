import { beforeEach, describe, expect, it, vi } from "vitest";
import { HARNESSES } from "../../canon/harnesses/index.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { MachineRecord } from "../../machines/types.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";

/**
 * harness_setup for an Antigravity agent with a sign-in home of its own (`agent_harness.sign_in_home`): setup probes
 * that home (`agy login --status` with its environment) and, signed in, records its account
 * `google-antigravity:<nodeId>~<home>` at once, its "Let my agents use it" switch starting as the computer's own
 * sign-in's. Before, the account was made only by a first chat, and every start was refused first because a missing
 * account reads as off: a new home could never start.
 */

const NODE = "node-7f3a";
const HOME = "agy2-home";
const STUDIO = { name: "studio", kind: "sidekick", nodeId: NODE } as unknown as MachineRecord;
const OWN_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const HOME_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER, HOME);
const AT = "2026-12-16T12:00:00.000Z";

const world = vi.hoisted(() => ({
  row: undefined as AgentHarnessRow | undefined,
  store: { version: 1, profiles: {} } as AuthProfileStore,
}));

vi.mock("../agent-harness/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-harness/store.js")>()),
  getAgentHarness: (id: string) => (world.row?.agentId === id ? world.row : undefined),
}));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStore: () => world.store,
}));
vi.mock("../../machines/store.js", () => ({
  readMachine: (name: string) => (name === "studio" ? STUDIO : undefined),
}));
vi.mock("./sign-in.js", () => ({
  harnessSignIn: (harness: string) =>
    harness === "antigravity"
      ? {
          provider: "google-antigravity",
          accountWords: "Google Antigravity account",
          agentUseSwitch: { default: "off" },
        }
      : undefined,
}));

const { DEFAULT_OWN_SIGN_IN_SETUP_DEPS, runOwnSignInSetup } = await import("./setup-own-sign-in.js");
const { recordMachineSignIn, machineSignInAccountOf, applyMachineSignIn } =
  await import("./machine-sign-in-account.js");
const { harnessAgentUseRefusal } = await import("../harness-permissions/index.js");
const { setAccountAgentUse, accountAgentUse } = await import("../auth-profiles/agent-use.js");

/** A teammate's start: work that is not a person's own chat. */
const TEAMMATE: { origin: TurnOrigin; inputProvenance: { kind: "inter_session" } } = {
  origin: { origin: "operator", passedOn: true },
  inputProvenance: { kind: "inter_session" },
};

function row(signInHome: string | null): AgentHarnessRow {
  return {
    agentId: "agy2",
    harness: "antigravity",
    machine: "studio",
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    effort: null,
    mcpServers: [],
    modelSetBy: null,
    routingProfile: null,
    signInHome,
  } as AgentHarnessRow;
}

/** The store's writer over the in-memory store: the real `recordMachineSignIn`, its lock a plain apply. */
const storeDeps = {
  read: () => world.store,
  update: (async ({ updater }: { updater: (store: AuthProfileStore) => boolean }) => {
    updater(world.store);
    return world.store;
  }) as never,
  markCooldown: vi.fn() as never,
  clearCooldown: vi.fn() as never,
};

function deps(probe: { signedIn: boolean; email: string | null } | undefined) {
  return {
    machine: (name: string) => (name === "studio" ? STUDIO : undefined),
    account: (target: { nodeId: string; home?: string }) =>
      machineSignInAccountOf(world.store, target, GOOGLE_ANTIGRAVITY_PROVIDER),
    tell: vi.fn(async () => undefined),
    probeHome: vi.fn(async () => (probe ? { readAt: Date.parse(AT), ...probe } : undefined)),
    recordProbed: vi.fn(
      async ({ email, readAt, ...params }: { email?: string; readAt: number } & Record<string, unknown>) =>
        recordMachineSignIn(
          {
            ...(params as { provider: string; nodeId: string; home: string; computerName: string }),
            now: Date.parse(AT),
            change: { kind: "probed", begunAt: readAt, ...(email ? { email } : {}) },
          },
          storeDeps,
        ),
    ),
  };
}

const setup = async (agent: AgentHarnessRow, probe: { signedIn: boolean; email: string | null } | undefined) => {
  const d = deps(probe);
  const read = await runOwnSignInSetup({ harness: HARNESSES.antigravity, row: agent, deps: d });
  return { read, deps: d };
};

/** The computer's own (default-home) sign-in, signed in, with its switch set as given. */
async function ownSignIn(allowed: boolean | undefined) {
  applyMachineSignIn(world.store, {
    provider: GOOGLE_ANTIGRAVITY_PROVIDER,
    nodeId: NODE,
    computerName: "studio",
    now: 1,
    change: { kind: "turn-ok" },
  });
  if (allowed !== undefined) {
    world.store.agentUse = { ...world.store.agentUse, [OWN_ID]: { allowed, by: "operator", at: AT } };
  }
}

const startRefusal = async () => await harnessAgentUseRefusal({ agentId: "agy2", ...TEAMMATE });

describe("harness_setup's live deps", () => {
  it("probe a sign-in home: the tool gives the gateway's probe, which the setup file itself cannot import", async () => {
    const { HARNESS_SETUP_OWN_SIGN_IN_DEPS } = await import("../tools/harness-setup.js");
    expect(typeof HARNESS_SETUP_OWN_SIGN_IN_DEPS.probeHome).toBe("function");
    expect(DEFAULT_OWN_SIGN_IN_SETUP_DEPS.probeHome).toBeUndefined();
  });

  it("with no probe given (no gateway), setup writes nothing, as for an offline probe", async () => {
    world.store = { version: 1, profiles: {} };
    const { probeHome: _probe, ...noProbe } = deps({ signedIn: true, email: "sam@example.com" });
    const read = await runOwnSignInSetup({ harness: HARNESSES.antigravity, row: row(HOME), deps: noProbe });
    expect(noProbe.recordProbed).not.toHaveBeenCalled();
    expect(world.store.profiles).toEqual({});
    expect(read).toMatchObject({ home: HOME, profileId: HOME_ID });
    expect(read?.account).toBeUndefined();
  });
});

describe("harness_setup records a sign-in home's account", () => {
  beforeEach(() => {
    world.store = { version: 1, profiles: {} };
    world.row = undefined;
  });

  it("a fresh home, set up while signed in there, can be started when the computer's own sign-in lets agents use it", async () => {
    await ownSignIn(true);
    world.row = row(HOME);
    await setup(world.row, { signedIn: true, email: "sam@example.com" });
    // The live error before: refused as agent use off, for want of the home's account.
    expect(await startRefusal()).toBeUndefined();
  });

  it("writes the ~<home> account, signed in, with the email the probe saw (not as told)", async () => {
    await ownSignIn(true);
    const { read, deps: d } = await setup(row(HOME), { signedIn: true, email: "sam@example.com" });
    expect(d.probeHome).toHaveBeenCalledWith({
      harness: "antigravity",
      machineName: "studio",
      nodeId: NODE,
      home: HOME,
    });
    expect(world.store.profiles[HOME_ID]).toMatchObject({
      type: "machine",
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      home: HOME,
      status: "signed-in",
      email: "sam@example.com",
      metadata: { computerName: "studio" },
    });
    expect(world.store.profiles[HOME_ID]?.metadata?.emailTold).toBeUndefined();
    expect(read).toMatchObject({
      computer: "studio",
      home: HOME,
      profileId: HOME_ID,
      account: { status: "signed-in" },
    });
    // The computer's own account is not touched.
    expect(world.store.profiles[OWN_ID]).toMatchObject({ status: "signed-in" });
    expect(world.store.profiles[OWN_ID]).not.toHaveProperty("home");
  });

  it("takes no stored answer for a sign-in made after it was read, in this setup or the next", async () => {
    const readAt = Date.parse(AT);
    const marks = () => world.store.profiles[HOME_ID]?.metadata;
    const live = (email: string, at: number) => ({
      ...deps(undefined),
      probeHome: async () => ({ signedIn: true, email, readAt: at }),
      recordProbed: async (params: Parameters<typeof DEFAULT_OWN_SIGN_IN_SETUP_DEPS.recordProbed>[0]) => {
        const { email: seen, readAt: begunAt, ...rest } = params;
        const change = { kind: "probed" as const, begunAt, ...(seen ? { email: seen } : {}) };
        return await recordMachineSignIn({ ...rest, now: begunAt + 40_000, change }, storeDeps);
      },
      tell: async ({ nodeId, home, told }: { nodeId: string; home?: string; told: object }) =>
        await recordMachineSignIn(
          {
            provider: GOOGLE_ANTIGRAVITY_PROVIDER,
            nodeId,
            ...(home ? { home } : {}),
            now: readAt + 30_000,
            change: { kind: "told", ...told },
          },
          storeDeps,
        ),
    });
    const run = (d: ReturnType<typeof live>, told?: { status: "signed-in" }) =>
      runOwnSignInSetup({ harness: HARNESSES.antigravity, row: row(HOME), ...(told ? { told } : {}), deps: d });

    // The read shows one account; another is signed in by hand; setup is told, on the stored answer.
    await run(live("one@example.test", readAt)); // pii-ok
    await run(live("one@example.test", readAt), { status: "signed-in" }); // pii-ok
    expect(marks()?.signInUnreadSince).toBe(String(readAt + 30_000));
    await run(live("one@example.test", readAt)); // pii-ok
    expect(marks()?.signInUnreadSince).toBe(String(readAt + 30_000));

    // A read made since says who it is: another account, for the operator to confirm.
    await run(live("two@example.test", readAt + 61_000)); // pii-ok
    expect(marks()).not.toHaveProperty("signInUnreadSince");
    expect(marks()?.identityDriftAt).toBeDefined();
  });

  it("starts the home's switch on when the computer's own sign-in is on", async () => {
    await ownSignIn(true);
    await setup(row(HOME), { signedIn: true, email: null });
    // The computer's own decision as it stands, its setter and time included.
    expect(world.store.agentUse?.[HOME_ID]).toEqual({ allowed: true, by: "operator", at: AT });
    expect(accountAgentUse(world.store, HOME_ID)?.allowed).toBe(true);
  });

  it("starts it off when the computer's own sign-in is off, and the refusal names the home and where to switch it", async () => {
    await ownSignIn(false);
    world.row = row(HOME);
    await setup(world.row, { signedIn: true, email: null });
    expect(world.store.agentUse?.[HOME_ID]).toMatchObject({ allowed: false });
    expect(await startRefusal()).toBe(
      "agy2 runs on the Google Antigravity account on studio (~/agy2-home), whose \"Let my agents use it\" switch is off, so only a person's own chat with agy2 can give it work. Ask the operator: they can switch it on in Accounts, on that account's row, or on the Machines tab, on studio's ~/agy2-home row.",
    );
  });

  it("copies nothing when the computer's own switch was never set: both read the provider's default", async () => {
    await ownSignIn(undefined);
    await setup(row(HOME), { signedIn: true, email: null });
    expect(world.store.profiles[HOME_ID]).toMatchObject({ status: "signed-in" });
    expect(world.store.agentUse?.[HOME_ID]).toBeUndefined();
    expect(accountAgentUse(world.store, HOME_ID)?.allowed).toBe(accountAgentUse(world.store, OWN_ID)?.allowed);
  });

  it("never overwrites a home the operator switched off: setup again with the computer's own on leaves it off", async () => {
    await ownSignIn(true);
    world.row = row(HOME);
    await setup(world.row, { signedIn: true, email: null });
    expect(
      await setAccountAgentUse(
        { profileId: HOME_ID, allowed: false, by: "operator", now: Date.parse(AT) + 1 },
        { update: storeDeps.update },
      ),
    ).toMatchObject({ ok: true });
    // Setup again, a session's turn and a re-auth's probe: none of them turns it back on.
    await setup(world.row, { signedIn: true, email: "sam@example.com" });
    await recordMachineSignIn(
      { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, home: HOME, now: 5, change: { kind: "turn-ok" } },
      storeDeps,
    );
    expect(world.store.agentUse?.[HOME_ID]).toMatchObject({ allowed: false });
    expect(await startRefusal()).toMatch(/switch is off/u);
  });

  it("never overwrites an off home on a write that really changes its account (expired, then signed in again)", async () => {
    await ownSignIn(true);
    world.row = row(HOME);
    await setup(world.row, { signedIn: true, email: null });
    await setAccountAgentUse(
      { profileId: HOME_ID, allowed: false, by: "operator", now: Date.parse(AT) + 1 },
      { update: storeDeps.update },
    );
    const off = structuredClone(world.store.agentUse?.[HOME_ID]);
    for (const change of [{ kind: "failed", status: "expired" }, { kind: "turn-ok" }] as const) {
      await recordMachineSignIn(
        { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, home: HOME, now: Date.parse(AT) + 10, change },
        storeDeps,
      );
    }
    expect(world.store.profiles[HOME_ID]).toMatchObject({ status: "signed-in" });
    expect(world.store.agentUse?.[HOME_ID]).toEqual(off);
  });

  it("a probe changes no existing home account's status: it anchors the email it saw on one that had none", async () => {
    await ownSignIn(true);
    applyMachineSignIn(world.store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      home: HOME,
      now: 2,
      change: { kind: "failed", status: "expired" },
    });
    const before = structuredClone(world.store);
    const { read } = await setup(row(HOME), { signedIn: true, email: "sam@example.com" });
    // The account stays expired. Made since the identity check, it had no email yet, so the first one the computer
    // showed becomes its anchor (machine-sign-in-identity.ts), kept as seen too; nothing else moves.
    expect(world.store).toEqual({
      ...before,
      profiles: {
        ...before.profiles,
        [HOME_ID]: {
          ...before.profiles[HOME_ID],
          email: "sam@example.com",
          metadata: { ...before.profiles[HOME_ID]?.metadata, seenEmail: "sam@example.com" },
        },
      },
    });
    expect(read?.account).toMatchObject({ status: "expired", email: "sam@example.com" });
  });

  it("never copies onto a home whose account a session already made, even with no setting of its own", async () => {
    await ownSignIn(false);
    applyMachineSignIn(world.store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      home: HOME,
      now: 2,
      change: { kind: "turn-ok" },
    });
    // Copied once, when the home's account was first made: the computer's own was off then.
    expect(world.store.agentUse?.[HOME_ID]).toMatchObject({ allowed: false });
    world.store.agentUse = { ...world.store.agentUse, [OWN_ID]: { allowed: true, by: "operator", at: AT } };
    await setup(row(HOME), { signedIn: true, email: null });
    expect(world.store.agentUse?.[HOME_ID]).toMatchObject({ allowed: false });
  });

  it.each([
    ["the home answered signed out", { signedIn: false, email: null }],
    ["the computer is offline or the probe failed", undefined],
  ])("writes nothing when %s", async (_name, probe) => {
    await ownSignIn(true);
    const { read, deps: d } = await setup(row(HOME), probe);
    expect(d.recordProbed).not.toHaveBeenCalled();
    expect(world.store.profiles[HOME_ID]).toBeUndefined();
    expect(world.store.agentUse?.[HOME_ID]).toBeUndefined();
    expect(read).toMatchObject({ home: HOME, profileId: HOME_ID });
    expect(read?.account).toBeUndefined();
  });

  it("leaves the default home as it was: no probe, no write, its own id", async () => {
    await ownSignIn(true);
    const before = structuredClone(world.store);
    const { read, deps: d } = await setup(row(null), { signedIn: true, email: "sam@example.com" });
    expect(d.probeHome).not.toHaveBeenCalled();
    expect(d.recordProbed).not.toHaveBeenCalled();
    expect(world.store).toEqual(before);
    expect(read).toMatchObject({ profileId: OWN_ID, account: { status: "signed-in" } });
    expect(read).not.toHaveProperty("home");
  });
});
