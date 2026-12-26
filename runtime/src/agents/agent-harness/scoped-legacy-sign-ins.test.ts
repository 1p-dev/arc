import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkBoundHarnessSessionPoolPolicy } from "../../gateway/harness-pool/allowed-harnesses.js";
import { resolveEffectiveHarnessPool } from "../../gateway/harness-pool/effective-pool.js";
import { writeHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import { buildLegacySignInMigrationReview, poolsHandlers } from "../../gateway/server-methods/pools.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, linkEntity, setSessionProjectId } from "../../projects/store.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { applyPoolAssignRequest, applyPoolHarnessSignInsChange } from "../routing/pool-assign-request.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } from "../routing/store.js";
import { runRoutingPoolAction } from "../tools/routing-pools.js";
import { eligibleHarnessesForEntry, resolveSessionStartTarget } from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

const fixture = vi.hoisted(() => ({
  store: {
    version: 1,
    profiles: {},
  } as AuthProfileStore,
  throwInResolveProjectIds: false,
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => fixture.store,
  loadAuthProfileStore: () => fixture.store,
}));

vi.mock("../harnesses/machine-sign-in-usage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../harnesses/machine-sign-in-usage.js")>();
  return {
    ...actual,
    resolveProjectIdsForAgentIds: (...args: Parameters<typeof actual.resolveProjectIdsForAgentIds>) => {
      if (fixture.throwInResolveProjectIds) {
        throw new Error("simulated project lookup failure");
      }
      return actual.resolveProjectIdsForAgentIds(...args);
    },
  };
});

let scratch = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;

async function addSidekickMachine(name: string, nodeId: string): Promise<void> {
  await changeMachine(name, () => ({
    write: {
      kind: "sidekick",
      name,
      nodeId,
      setup: [],
      notes: "",
      provenance: { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 },
    },
    result: undefined,
  }));
}

function writeRawHarnessSignInRefs(poolId: string, rawJson: string | null): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  handle.db.prepare("UPDATE account_pools SET harness_sign_in_refs_json = ? WHERE id = ?").run(rawJson, poolId);
  handle.bump();
  flushRouterCaches();
}

const ALPHA_REF = "google-antigravity:node-shared-pc-1111~alpha-home";

/** An Antigravity agent on its own fixed sign-in (`ALPHA_REF`), in one project. */
async function addAlphaAgent(projectId: string): Promise<void> {
  await setAgentHarness({
    ...defaultAgentHarnessRow("agy-alpha", "antigravity"),
    machine: "shared-pc",
    signInHome: "alpha-home",
  });
  linkEntity("agent", "agy-alpha", [projectId]);
}

/** Start a new chat of that agent, and check an existing one the way a resume does. */
async function startAndResumeAlpha(projectId: string) {
  const poolScope = { agentId: "agy-alpha", projectId };
  const start = await resolveSessionStartTarget({ agentId: "agy-alpha", cfg: {}, poolScope, store: fixture.store });
  const created = createSessionTarget({
    sessionKey: "agent:agy-alpha:acp:33333333-3333-4333-8333-333333333333",
    agentId: "agy-alpha",
    kind: "harness",
    harness: "antigravity",
    place: { kind: "sidekick", name: "shared-pc", nodeId: "node-shared-pc-1111" },
    signIn: { home: "alpha-home" },
  });
  if (!created.ok || created.target.kind !== "harness") {
    throw new Error("expected harness target");
  }
  const effective = resolveEffectiveHarnessPool({ harness: "antigravity", scope: poolScope, cfg: {} });
  const resume = checkBoundHarnessSessionPoolPolicy({
    effectivePool: effective,
    harness: "antigravity",
    boundTarget: created.target,
    rowHarness: "antigravity",
    sessionProjectId: projectId,
  });
  return { start, effective, resume };
}

function writeDefaultPoolSignIns(
  harnessSignInRefs: string[] | undefined,
  allowedHarnesses?: Parameters<typeof writeAccountPool>[0]["allowedHarnesses"],
): void {
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: [],
    strategy: { kind: "inherit" },
    ...(harnessSignInRefs ? { harnessSignInRefs } : {}),
    ...(allowedHarnesses ? { allowedHarnesses } : {}),
  });
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "scoped-legacy-sign-ins-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(scratch, "state", "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "state", "routing.db"));
  flushRouterCaches();
  fixture.store = { version: 1, profiles: {} };
  fixture.throwInResolveProjectIds = false;
  await addSidekickMachine("shared-pc", "node-shared-pc-1111");
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: [],
    strategy: { kind: "inherit" },
  });
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("scoped legacy access for fixed machine sign-ins", () => {
  it("starts, and offers in the menu, no sign-in taken out of Antigravity's list or while that can't be told", async () => {
    // A pool of the project's own, which never listed sign-ins: the chat settles without the harness's settings.
    const project = createProject({ name: "Alpha", defaultPoolId: "pool-alpha", allowedPools: ["pool-alpha"] });
    writeAccountPool({
      id: "pool-alpha",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    await addAlphaAgent(project.id);
    const poolScope = { agentId: "agy-alpha", projectId: project.id };
    const ask = async () => ({
      start: await resolveSessionStartTarget({ agentId: "agy-alpha", cfg: {}, poolScope, store: fixture.store }),
      menu: eligibleHarnessesForEntry({
        agentId: "agy-alpha",
        projectId: project.id,
        cfg: {},
        store: fixture.store,
      }).harnesses.find((option) => option.harness === "antigravity"),
    });
    expect(await ask()).toMatchObject({ start: { kind: "target" }, menu: { eligible: true } });

    const cases: Array<[string[], string]> = [
      [[ALPHA_REF], "own_sign_in_taken_out"],
      [ALPHA_REF as never, "harness_settings_unreadable"],
    ];
    for (const [out, code] of cases) {
      writeHarnessPoolRecord("antigravity", { accounts: [], out });
      expect(await ask()).toMatchObject({ start: { kind: "refused", code }, menu: { eligible: false, code } });
    }
  });

  it("allows an unswitched Antigravity agent in its own project when the pool has no explicit harnessSignInRefs, and enforces strict membership once explicit refs or corrupt JSON exist", async () => {
    const projectAlpha = createProject({
      name: "Alpha",
      defaultPoolId: "pool-alpha",
      allowedPools: ["pool-alpha"],
    });
    writeAccountPool({
      id: "pool-alpha",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-alpha", "antigravity"),
      machine: "shared-pc",
      signInHome: "alpha-home",
    });
    linkEntity("agent", "agy-alpha", [projectAlpha.id]);

    // 1) Own project, pool has no explicit harnessSignInRefs -> scoped legacy access holds.
    const legacyOk = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(legacyOk.kind).toBe("target");
    if (legacyOk.kind === "target") {
      expect(legacyOk.target.signInHome).toBe("alpha-home");
    }

    // 2) Pool adds an explicit harnessSignInRefs list excluding alpha-home -> strict membership enforced!
    writeAccountPool({
      id: "pool-alpha",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-shared-pc-1111~other-home"],
    });
    const excluded = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(excluded).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_not_listed",
    });

    // Resume of an existing bound session is also refused when explicit refs exclude it.
    const sessionKey = "agent:agy-alpha:acp:11111111-1111-4111-8111-111111111111";
    setSessionProjectId(sessionKey, projectAlpha.id);
    const created = createSessionTarget({
      sessionKey,
      agentId: "agy-alpha",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "shared-pc", nodeId: "node-shared-pc-1111" },
      signIn: { home: "alpha-home" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok || created.target.kind !== "harness") {
      throw new Error("expected harness target");
    }
    const effective = resolveEffectiveHarnessPool({
      harness: "antigravity",
      scope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      cfg: {},
    });
    const resumeExcluded = checkBoundHarnessSessionPoolPolicy({
      effectivePool: effective,
      harness: "antigravity",
      boundTarget: created.target,
      rowHarness: "antigravity",
    });
    expect(resumeExcluded).toMatchObject({
      ok: false,
      code: "pool_sign_in_revoked",
    });

    // 3) Corrupt harness_sign_in_refs_json -> fails closed, never falls back to legacy.
    writeRawHarnessSignInRefs("pool-alpha", "{not-json");
    const unreadable = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(unreadable).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_refs_unreadable",
    });

    // 4) Explicitly listing alpha-home restores access cleanly.
    writeAccountPool({
      id: "pool-alpha",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-shared-pc-1111~alpha-home"],
    });
    const explicitOk = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(explicitOk.kind).toBe("target");
  });

  it("refuses a fixed sign-in on start and resume when the project names a pool that has no row", async () => {
    const project = createProject({ name: "Alpha", defaultPoolId: "pool-gone", allowedPools: ["pool-gone"] });
    await addAlphaAgent(project.id);
    const { start, resume } = await startAndResumeAlpha(project.id);
    expect(start).toMatchObject({ kind: "refused", code: "pool_sign_in_not_listed" });
    expect(resume).toMatchObject({ ok: false, code: "pool_sign_in_revoked" });
  });

  it("refuses a fixed sign-in on Default Pool while the pool store can't be opened, and allows it when Default Pool isn't seeded yet", async () => {
    const project = createProject({ name: "Alpha", defaultPoolId: DEFAULT_ACCOUNT_POOL_ID });
    await addAlphaAgent(project.id);
    writeDefaultPoolSignIns([]);

    // A folder in place of the file: the store can't be opened, and no other pool was ever set.
    setRoutingDbPathForTests(fs.mkdtempSync(path.join(scratch, "no-store-")));
    const down = await startAndResumeAlpha(project.id);
    expect(down.effective).toMatchObject({ unreadable: false, source: "project", poolId: DEFAULT_ACCOUNT_POOL_ID });
    expect(down.start).toMatchObject({ kind: "refused", code: "pool_sign_in_refs_unreadable" });
    expect(down.resume).toMatchObject({ ok: false, code: "pool_sign_in_refs_unreadable" });

    setRoutingDbPathForTests(path.join(scratch, "state", "routing-new.db"));
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();
    const unseeded = await startAndResumeAlpha(project.id);
    expect(unseeded.start.kind).toBe("target");
    expect(unseeded.resume).toEqual({ ok: true });
  });

  it("judges an agent with no pool of its own, in a project with no pool settings, by Default Pool's sign-in list", async () => {
    const project = createProject({ name: "No Pool Settings" });
    await addAlphaAgent(project.id);
    const run = async () => {
      const result = await startAndResumeAlpha(project.id);
      expect(result.effective).toMatchObject({ unreadable: false, source: "legacy" });
      return result;
    };

    // Never listed: works as before.
    const neverListed = await run();
    expect(neverListed.start.kind).toBe("target");
    expect(neverListed.resume).toEqual({ ok: true });

    // Listed only in another pool: refused, naming the pool it would have to be in.
    writeAccountPool({
      id: "pool-other",
      name: "Other Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [ALPHA_REF],
    });
    const listedElsewhere = await run();
    expect(listedElsewhere.start).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_not_listed",
      error: expect.stringContaining('Account pool "Default Pool" does not include'),
    });
    expect(listedElsewhere.resume).toMatchObject({ ok: false, code: "pool_sign_in_revoked" });

    writeDefaultPoolSignIns([ALPHA_REF]);
    const listed = await run();
    expect(listed.start).toMatchObject({ kind: "target", target: { signInHome: "alpha-home" } });
    expect(listed.resume).toEqual({ ok: true });

    for (const refs of [[], ["google-antigravity:node-shared-pc-1111~other-home"]]) {
      writeDefaultPoolSignIns(refs);
      const leftOut = await run();
      expect(leftOut.start).toMatchObject({
        kind: "refused",
        code: "pool_sign_in_not_listed",
        error: expect.stringContaining("Default Pool"),
      });
      expect(leftOut.resume).toMatchObject({ ok: false, code: "pool_sign_in_revoked" });
    }

    writeRawHarnessSignInRefs(DEFAULT_ACCOUNT_POOL_ID, "{not-json");
    const unreadable = await run();
    expect(unreadable.start).toMatchObject({ kind: "refused", code: "pool_sign_in_refs_unreadable" });
    expect(unreadable.resume).toMatchObject({ ok: false, code: "pool_sign_in_refs_unreadable" });
  });

  // `undefined`: Default Pool has never listed a sign-in.
  it.each([{ refs: undefined }, { refs: [ALPHA_REF] }])(
    "starts an agent on its own sign-in only when Default Pool allows its harness (sign-ins: $refs)",
    async ({ refs }) => {
      const project = createProject({ name: "No Pool Settings" });
      await addAlphaAgent(project.id);
      writeDefaultPoolSignIns(refs, ["arc", "antigravity"]);
      expect((await startAndResumeAlpha(project.id)).start.kind).toBe("target");

      writeDefaultPoolSignIns(refs, ["arc", "claude"]);
      expect((await startAndResumeAlpha(project.id)).start).toMatchObject({
        kind: "refused",
        code: "pool_harness_not_allowed",
        error: expect.stringContaining("Default Pool"),
      });
    },
  );

  it.each([{ refs: undefined }, { refs: [ALPHA_REF] }])(
    "resumes an agent on its own sign-in only when Default Pool allows its harness (sign-ins: $refs)",
    async ({ refs }) => {
      const project = createProject({ name: "No Pool Settings" });
      await addAlphaAgent(project.id);
      writeDefaultPoolSignIns(refs, ["arc", "antigravity"]);
      expect((await startAndResumeAlpha(project.id)).resume).toEqual({ ok: true });

      writeDefaultPoolSignIns(refs, ["arc", "claude"]);
      expect((await startAndResumeAlpha(project.id)).resume).toMatchObject({
        ok: false,
        code: "pool_harness_not_allowed",
        error: expect.stringContaining("Default Pool"),
      });
    },
  );

  it("refuses a fixed sign-in after the pool store was recreated empty on an install with named pools", async () => {
    const project = createProject({ name: "No Pool Settings" });
    await addAlphaAgent(project.id);
    writeAccountPool({
      id: "pool-other",
      name: "Other Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    expect((await startAndResumeAlpha(project.id)).start.kind).toBe("target");

    const dbPath = path.join(scratch, "state", "routing.db");
    closeRoutingStore();
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    }
    setRoutingDbPathForTests(dbPath);
    const { start, resume } = await startAndResumeAlpha(project.id);
    expect(start).toMatchObject({ kind: "refused", code: "pool_unreadable" });
    expect(resume).toMatchObject({ ok: false, code: "pool_sign_in_revoked" });
  });

  it("never silently swaps a default-home Antigravity agent onto another named home listed in its pool", async () => {
    const projectAlpha = createProject({
      name: "Alpha",
      defaultPoolId: "pool-alpha",
      allowedPools: ["pool-alpha"],
    });
    writeAccountPool({
      id: "pool-alpha",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: ["google-antigravity:node-shared-pc-1111~other-home"],
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-default-home", "antigravity"),
      machine: "shared-pc",
      signInHome: null,
    });
    linkEntity("agent", "agy-default-home", [projectAlpha.id]);

    const res = await resolveSessionStartTarget({
      agentId: "agy-default-home",
      cfg: {},
      poolScope: { agentId: "agy-default-home", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(res).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_not_listed",
    });
  });

  it("requires explicit harnessSignInRefs for cross-project starts and foreign-pool sessions", async () => {
    const projectOne = createProject({
      name: "Company One",
      defaultPoolId: "pool-one",
      allowedPools: ["pool-one"],
    });
    const projectTwo = createProject({
      name: "Company Two",
      defaultPoolId: "pool-two",
      allowedPools: ["pool-two"],
    });
    writeAccountPool({
      id: "pool-one",
      name: "Pool One",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-two",
      name: "Pool Two",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-one", "antigravity"),
      machine: "shared-pc",
      signInHome: "one-home",
    });
    linkEntity("agent", "agy-one", [projectOne.id]);

    // Cross-project start into Company Two (whose pool-two has NO explicit refs) must be refused!
    const crossProject = await resolveSessionStartTarget({
      agentId: "agy-one",
      cfg: {},
      poolScope: { agentId: "agy-one", projectId: projectTwo.id },
      store: fixture.store,
    });
    expect(crossProject).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_not_listed",
    });

    // Operator-picked foreign pool on a session in Company One also requires explicit membership.
    const foreignPool = await resolveSessionStartTarget({
      agentId: "agy-one",
      cfg: {},
      poolScope: {
        agentId: "agy-one",
        projectId: projectOne.id,
        sessionPoolId: "pool-two",
        sessionPoolAssignedBy: "operator",
      },
      store: fixture.store,
    });
    expect(foreignPool).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_not_listed",
    });
  });

  it("produces a read-only migration review classifying inferred vs ambiguous bindings, never mutating Default Pool, and redacts it for software callers", async () => {
    const projectOne = createProject({
      name: "Company One",
      defaultPoolId: "pool-one",
      allowedPools: ["pool-one"],
    });
    const projectTwo = createProject({
      name: "Company Two",
      defaultPoolId: "pool-two",
      allowedPools: ["pool-two"],
    });
    writeAccountPool({
      id: "pool-one",
      name: "Pool One",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-two",
      name: "Pool Two",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    // Single-project clean legacy agent -> inferred for pool-one.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-clean", "antigravity"),
      machine: "shared-pc",
      signInHome: "clean-home",
    });
    linkEntity("agent", "agy-clean", [projectOne.id]);

    // Two agents in different projects sharing one sign-in -> ambiguous.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-shared-a", "antigravity"),
      machine: "shared-pc",
      signInHome: "shared-home",
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-shared-b", "antigravity"),
      machine: "shared-pc",
      signInHome: "shared-home",
    });
    linkEntity("agent", "agy-shared-a", [projectOne.id]);
    linkEntity("agent", "agy-shared-b", [projectTwo.id]);
    writeAgentPool("agy-shared-a", "pool-one");
    writeAgentPool("agy-shared-b", "pool-two");

    const review = buildLegacySignInMigrationReview({ store: fixture.store });
    const cleanRow = review.find((row) => row.home === "clean-home");
    const sharedRow = review.find((row) => row.home === "shared-home");
    expect(cleanRow).toMatchObject({
      status: "inferred",
      inferredPoolIds: ["pool-one"],
      agentIds: ["agy-clean"],
    });
    expect(sharedRow).toMatchObject({
      status: "ambiguous",
      inferredPoolIds: ["pool-one", "pool-two"],
    });
    // Never seeds Default Pool.
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.harnessSignInRefs).toBeUndefined();

    // Operator pools.list includes legacySignInReview; software caller pools.list omits it.
    let operatorPayload: Record<string, unknown> | undefined;
    await poolsHandlers["pools.list"]({
      params: {},
      respond: (ok, payload) => {
        if (ok) {
          operatorPayload = payload as Record<string, unknown>;
        }
      },
      client: {
        connect: {
          role: "operator",
          scopes: ["operator.read", "operator.admin"],
          client: { id: "webchat-ui", displayName: "Arc Web UI" },
        },
      } as never,
      context: {} as never,
      req: {} as never,
      isWebchatConnect: () => false,
    });
    const operatorReview = operatorPayload?.legacySignInReview;
    expect(Array.isArray(operatorReview)).toBe(true);
    expect(Array.isArray(operatorReview) ? operatorReview.length : 0).toBeGreaterThanOrEqual(2);

    let softwarePayload: Record<string, unknown> | undefined;
    await poolsHandlers["pools.list"]({
      params: {},
      respond: (ok, payload) => {
        if (ok) {
          softwarePayload = payload as Record<string, unknown>;
        }
      },
      client: {
        connect: { role: "operator", scopes: ["operator.read"] },
        internal: { platformCaller: { kind: "service", actor: "svc:test" } },
      } as never,
      context: {} as never,
      req: {} as never,
      isWebchatConnect: () => false,
    });
    expect(softwarePayload?.legacySignInReview).toBeUndefined();
  });

  it("keeps an emptied harnessSignInRefs list ([]) distinct from NULL so removing the last sign-in enforces explicit membership", async () => {
    const projectAlpha = createProject({
      name: "Alpha Empty Probe",
      defaultPoolId: "pool-alpha",
      allowedPools: ["pool-alpha"],
    });
    const alphaRef = "google-antigravity:node-shared-pc-1111~alpha-home";
    writeAccountPool({
      id: "pool-alpha",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [alphaRef],
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-alpha", "antigravity"),
      machine: "shared-pc",
      signInHome: "alpha-home",
    });
    linkEntity("agent", "agy-alpha", [projectAlpha.id]);

    // 1) Listed explicitly -> start succeeds via membership.
    const listedStart = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(listedStart.kind).toBe("target");

    // 2) Operator empties harnessSignInRefs to [] -> persisted as explicit [], NOT NULL.
    let updateOk = false;
    let updatedPool: Record<string, unknown> | undefined;
    await poolsHandlers["pools.update"]({
      params: { id: "pool-alpha", harnessSignInRefs: [] },
      respond: (ok, payload) => {
        updateOk = ok;
        updatedPool = (payload as { pool?: Record<string, unknown> } | undefined)?.pool;
      },
      client: {
        connect: {
          role: "operator",
          scopes: ["operator.read", "operator.admin"],
          client: { id: "webchat-ui", displayName: "Arc Web UI" },
        },
      } as never,
      context: {} as never,
      req: {} as never,
      isWebchatConnect: () => false,
    });
    expect(updateOk).toBe(true);
    expect(updatedPool?.harnessSignInRefs).toEqual([]);
    expect(readAccountPool("pool-alpha")?.harnessSignInRefs).toEqual([]);

    // Start is refused under explicit membership.
    const afterEmpty = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(afterEmpty).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_not_listed",
    });

    // Resume of a bound session is also refused.
    const sessionKey = "agent:agy-alpha:acp:22222222-2222-4222-8222-222222222222";
    setSessionProjectId(sessionKey, projectAlpha.id);
    const created = createSessionTarget({
      sessionKey,
      agentId: "agy-alpha",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "shared-pc", nodeId: "node-shared-pc-1111" },
      signIn: { home: "alpha-home" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok || created.target.kind !== "harness") {
      throw new Error("expected harness target");
    }
    const effective = resolveEffectiveHarnessPool({
      harness: "antigravity",
      scope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      cfg: {},
    });
    expect(
      checkBoundHarnessSessionPoolPolicy({
        effectivePool: effective,
        harness: "antigravity",
        boundTarget: created.target,
        rowHarness: "antigravity",
      }),
    ).toMatchObject({ ok: false, code: "pool_sign_in_revoked" });

    // Migration review classifies the sign-in as ambiguous because the pool explicitly excludes it.
    const review = buildLegacySignInMigrationReview({ store: fixture.store });
    expect(review.find((row) => row.profileId === alphaRef)).toMatchObject({ status: "ambiguous" });
  });

  it("requires explicit membership on an unconfigured pool when the agent's sign-in is listed in another pool allowed by the session's project", async () => {
    const alphaRef = "google-antigravity:node-shared-pc-1111~alpha-home";
    const projectAlpha = createProject({
      name: "Alpha Two Pools",
      defaultPoolId: "pool-unconfigured",
      allowedPools: ["pool-unconfigured", "pool-explicit"],
    });
    writeAccountPool({
      id: "pool-unconfigured",
      name: "Unconfigured Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-explicit",
      name: "Explicit Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [alphaRef],
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-alpha", "antigravity"),
      machine: "shared-pc",
      signInHome: "alpha-home",
    });
    linkEntity("agent", "agy-alpha", [projectAlpha.id]);

    // Settled on pool-unconfigured (NULL refs), but alphaRef is explicitly assigned to pool-explicit
    // within the same project -> explicit assignment wins, strict membership refuses.
    const onUnconfigured = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(onUnconfigured).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_not_listed",
    });

    // When the session settles on pool-explicit (where it IS listed), start succeeds.
    const onExplicit = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: {
        agentId: "agy-alpha",
        projectId: projectAlpha.id,
        sessionPoolId: "pool-explicit",
        sessionPoolAssignedBy: "operator",
      },
      store: fixture.store,
    });
    expect(onExplicit.kind).toBe("target");
  });

  it("guards buildLegacySignInMigrationReview so an internal throw logs and omits the review without failing pools.list", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-throw", "antigravity"),
      machine: "shared-pc",
      signInHome: "throw-home",
    });

    // Direct call with throwing resolver returns [] instead of throwing.
    expect(
      buildLegacySignInMigrationReview({
        store: fixture.store,
        resolveProjectIds: () => {
          throw new Error("boom");
        },
      }),
    ).toEqual([]);

    // End-to-end pools.list succeeds even when resolveProjectIdsForAgentIds throws.
    fixture.throwInResolveProjectIds = true;
    let listOk = false;
    let listPayload: Record<string, unknown> | undefined;
    await poolsHandlers["pools.list"]({
      params: {},
      respond: (ok, payload) => {
        listOk = ok;
        if (ok) {
          listPayload = payload as Record<string, unknown>;
        }
      },
      client: {
        connect: {
          role: "operator",
          scopes: ["operator.read", "operator.admin"],
          client: { id: "webchat-ui", displayName: "Arc Web UI" },
        },
      } as never,
      context: {} as never,
      req: {} as never,
      isWebchatConnect: () => false,
    });
    expect(listOk).toBe(true);
    expect(Array.isArray(listPayload?.pools)).toBe(true);
    expect(listPayload?.legacySignInReview).toBeUndefined();
  });

  it("stores [] on pools.update with null when the pool has a sign-in or an unreadable list, while leaving a never-listed pool unset", async () => {
    const projectAlpha = createProject({
      name: "Alpha Null Clear",
      defaultPoolId: "pool-alpha",
      allowedPools: ["pool-alpha", "pool-never-listed"],
    });
    const alphaRef = "google-antigravity:node-shared-pc-1111~alpha-home";
    writeAccountPool({
      id: "pool-alpha",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [alphaRef],
    });
    writeAccountPool({
      id: "pool-never-listed",
      name: "Never Listed Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-alpha", "antigravity"),
      machine: "shared-pc",
      signInHome: "alpha-home",
    });
    linkEntity("agent", "agy-alpha", [projectAlpha.id]);

    const operatorClient = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.admin"],
        client: { id: "webchat-ui", displayName: "Arc Web UI" },
      },
    } as never;

    // 1) pools.update with null on a pool with one sign-in stores [] and enforces explicit membership.
    let ok1 = false;
    await poolsHandlers["pools.update"]({
      params: { id: "pool-alpha", harnessSignInRefs: null },
      respond: (ok) => {
        ok1 = ok;
      },
      client: operatorClient,
      context: {} as never,
      req: {} as never,
      isWebchatConnect: () => false,
    });
    expect(ok1).toBe(true);
    expect(readAccountPool("pool-alpha")?.harnessSignInRefs).toEqual([]);
    const afterRemove = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(afterRemove).toMatchObject({ kind: "refused", code: "pool_sign_in_not_listed" });

    // 2) pools.update with null on a pool whose stored list is unreadable repairs to [] and enforces explicit membership.
    writeRawHarnessSignInRefs("pool-alpha", "{unreadable-json");
    let ok2 = false;
    await poolsHandlers["pools.update"]({
      params: { id: "pool-alpha", harnessSignInRefs: null },
      respond: (ok) => {
        ok2 = ok;
      },
      client: operatorClient,
      context: {} as never,
      req: {} as never,
      isWebchatConnect: () => false,
    });
    expect(ok2).toBe(true);
    expect(readAccountPool("pool-alpha")?.harnessSignInRefs).toEqual([]);
    expect(readAccountPool("pool-alpha")?.harnessSignInRefsError).toBeUndefined();
    const afterRepair = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(afterRepair).toMatchObject({ kind: "refused", code: "pool_sign_in_not_listed" });

    // 3) pools.update with null on a never-listed pool leaves it never listed (undefined / NULL).
    let ok3 = false;
    await poolsHandlers["pools.update"]({
      params: { id: "pool-never-listed", harnessSignInRefs: null },
      respond: (ok) => {
        ok3 = ok;
      },
      client: operatorClient,
      context: {} as never,
      req: {} as never,
      isWebchatConnect: () => false,
    });
    expect(ok3).toBe(true);
    expect(readAccountPool("pool-never-listed")?.harnessSignInRefs).toBeUndefined();
  });

  it("stores [] when a null-clear card is approved, refuses a stale card if a list was added meanwhile, and evaluates the live row at write time", async () => {
    const projectAlpha = createProject({
      name: "Alpha Card Null Clear",
      defaultPoolId: "pool-alpha",
      allowedPools: ["pool-alpha"],
    });
    const alphaRef = "google-antigravity:node-shared-pc-1111~alpha-home";
    writeAccountPool({
      id: "pool-alpha",
      name: "Alpha Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [alphaRef],
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-alpha", "antigravity"),
      machine: "shared-pc",
      signInHome: "alpha-home",
    });
    linkEntity("agent", "agy-alpha", [projectAlpha.id]);

    const asked: Array<{ change: Record<string, unknown>; reason: string }> = [];
    const deps = {
      agentId: "main",
      sessionKey: "agent:main:main",
      operatorDeviceTurn: { origin: { origin: "operator" as const, passedOn: false } },
      readAuthStore: () => fixture.store,
      askAccess: vi.fn(async (params: { change: Record<string, unknown>; reason: string }) => {
        asked.push({ change: params.change, reason: params.reason });
        return {
          ok: true as const,
          message: "Waiting for operator confirmation.",
          requestId: `req-${asked.length}`,
          question: params.reason,
          alreadyAsked: false,
        };
      }) as NonNullable<Parameters<typeof runRoutingPoolAction>[2]["askAccess"]>,
    };

    // 1) Tool with null on a pool that currently holds alphaRef -> card mentions no sign-ins -> approval stores [].
    const res = await runRoutingPoolAction(
      "set_pool_harness_sign_ins",
      { poolId: "pool-alpha", harnessSignInRefs: null },
      deps,
    );
    expect(res).toMatchObject({ status: "pending" });
    expect(asked[0]?.reason).toMatch(/no (?:harness )?sign-ins/i);
    await applyPoolAssignRequest(asked[0].change as Parameters<typeof applyPoolAssignRequest>[0]);
    expect(readAccountPool("pool-alpha")?.harnessSignInRefs).toEqual([]);
    const afterCard = await resolveSessionStartTarget({
      agentId: "agy-alpha",
      cfg: {},
      poolScope: { agentId: "agy-alpha", projectId: projectAlpha.id },
      store: fixture.store,
    });
    expect(afterCard).toMatchObject({ kind: "refused", code: "pool_sign_in_not_listed" });

    // 2) Card raised with null on a never-listed pool says unchanged; if a list is set before approval,
    // the real card approval is refused as stale (leaving the newly added list intact), while a direct
    // write-time apply against the live pool resolves null to [].
    writeAccountPool({
      id: "pool-late",
      name: "Late Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    expect(readAccountPool("pool-late")?.harnessSignInRefs).toBeUndefined();
    const resLate = await runRoutingPoolAction(
      "set_pool_harness_sign_ins",
      { poolId: "pool-late", harnessSignInRefs: null },
      deps,
    );
    expect(resLate).toMatchObject({ status: "pending" });
    expect(asked[1]?.reason).toMatch(/never had a list/i);
    // List is set between card creation and approval:
    writeAccountPool({
      ...readAccountPool("pool-late")!,
      harnessSignInRefs: [alphaRef],
    });
    await expect(
      applyPoolAssignRequest(asked[1].change as Parameters<typeof applyPoolAssignRequest>[0]),
    ).rejects.toThrow(/this pool changed/i);
    expect(readAccountPool("pool-late")?.harnessSignInRefs).toEqual([alphaRef]);

    const appliedLate = applyPoolHarnessSignInsChange({
      poolId: "pool-late",
      harnessSignInRefs: null,
    });
    expect(appliedLate.ok).toBe(true);
    expect(readAccountPool("pool-late")?.harnessSignInRefs).toEqual([]);
  });
});
