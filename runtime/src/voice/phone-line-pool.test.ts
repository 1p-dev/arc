/**
 * Which account pool pays for a self-hosted phone line's reply, against a real pools file. The line's own pool pays or
 * the call is refused: no other pool is ever asked. Pools that can't be read are read again for a few seconds first.
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notifyOperator = vi.hoisted(() => vi.fn(async (_input: { message: string }): Promise<unknown> => undefined));
vi.mock("../channels/operator/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/operator/registry.js")>()),
  notifyOperator,
}));

// One voice that can speak on a call, on OpenAI's connection.
const voice = vi.hoisted(() => ({
  id: "openai",
  label: "OpenAI",
  connection: "openai",
  synthesize: vi.fn(),
  synthesizeTelephony: vi.fn(),
}));
vi.mock("../tts/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tts/provider-registry.js")>()),
  listSpeechProviders: () => [voice],
  getSpeechProvider: (id: string) => (id === "openai" ? voice : undefined),
}));

import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import { resetRoutingDbDegradedWarnForTests } from "../agents/routing/pool-fence-seen.js";
import {
  type AccountPoolWrite,
  deleteAccountPool,
  writeAccountPool,
  writeAgentPool,
} from "../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject, setSessionProjectId, updateProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  phoneLinePoolNow,
  phoneLinePoolRefusalAfterNoAnswer,
  resetPhoneLinePoolNotices,
  resolvePhoneLinePool,
  settlePhoneLinePool,
} from "./phone-line-pool.js";

const LINE = "+442079460000";
let dir = "";

function writePool(id: string, over: Partial<AccountPoolWrite> = {}) {
  writeAccountPool({
    id,
    name: id === "default" ? "Default Pool" : "Reception",
    isDefault: id === "default",
    accountOrder: [`anthropic:${id}`],
    strategy: { kind: "inherit" },
    ...over,
  });
}

/** A directory in the file's place: the store cannot open it. */
function makePoolsUnreadable() {
  setRoutingDbPathForTests(mkdtempSync(path.join(dir, "not-a-file-")));
}

async function notices(count: number): Promise<string[]> {
  await vi.waitFor(() => expect(notifyOperator).toHaveBeenCalledTimes(count));
  return notifyOperator.mock.calls.map(([input]) => input.message);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "phone-line-pool-"));
  setPlayerOneDbPathForTests(null);
  resetRoutingDbDegradedWarnForTests();
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  writeFileSync(
    path.join(dir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "test-default" },
        "openai:default": { type: "api_key", provider: "openai", key: "test-openai" },
        "anthropic:reception": { type: "api_key", provider: "anthropic", key: "test-reception" },
      },
    }),
  );
  vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
  vi.stubEnv("PLAYER_ONE_AGENT_DIR", dir);
  clearRuntimeAuthProfileStoreSnapshots();
  resetPhoneLinePoolNotices();
  notifyOperator.mockReset().mockResolvedValue(undefined);
  writePool("default");
  writePool("reception");
  // Everything written is in the file itself, so a test may copy it.
  closeRoutingStore();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  clearRuntimeAuthProfileStoreSnapshots();
  setRoutingDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  closePlayerOneDb();
  resetRoutingDbDegradedWarnForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("resolvePhoneLinePool", () => {
  it("pays from the pool the line names, and from Default when it names none, with no notice", async () => {
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception" })).toEqual({
      kind: "pays",
      poolId: "reception",
    });
    expect(await resolvePhoneLinePool({ line: LINE })).toEqual({ kind: "pays" });
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("pays from the line's pool once pools that couldn't be read can be read again", async () => {
    const file = path.join(dir, "late.db");
    mkdirSync(file);
    setRoutingDbPathForTests(file);
    const asked = resolvePhoneLinePool({ line: LINE, poolId: "reception" });
    rmSync(file, { recursive: true });
    copyFileSync(path.join(dir, "routing.db"), file);
    expect(await asked).toEqual({ kind: "pays", poolId: "reception" });
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("refuses the call when the pools still can't be read, and tells the operator line, pool and why, once", async () => {
    makePoolsUnreadable();
    const refused = { kind: "refused", line: LINE, pool: "reception", reason: "The account pools couldn't be read." };
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception" })).toEqual(refused);
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception" })).toEqual(refused);
    const [message] = await notices(1);
    expect(message).toContain(LINE);
    expect(message).toContain('"reception"');
    expect(message).toContain("couldn't be read");
  }, 15_000);

  it("refuses a deleted pool and never names Default in its place", async () => {
    deleteAccountPool("reception");
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception" })).toMatchObject({
      kind: "refused",
      pool: "reception",
      reason: expect.stringContaining("could not be found"),
    });
    const [message] = await notices(1);
    expect(message).toContain(LINE);
    expect(message).toContain("responsePoolId");
  });

  it("refuses a pool with chat turned off, the Default Pool of a line that names none included", async () => {
    writePool("reception", { disabledKinds: { chat: true } });
    writePool("default", { disabledKinds: { chat: true } });
    const reason = expect.stringContaining("Chat is turned off");
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception" })).toMatchObject({ kind: "refused", reason });
    expect(await resolvePhoneLinePool({ line: LINE })).toMatchObject({ kind: "refused", pool: "default", reason });
  });

  it("refuses a pool that has no account to listen with, though Default has one", async () => {
    writePool("default", { accountOrder: ["anthropic:default", "openai:default"] });
    const voice = { cfg: {}, listeningProvider: "openai", speaking: false };
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception", voice })).toMatchObject({
      kind: "refused",
      pool: "reception",
      reason: expect.stringContaining("can listen to calls"),
    });
    expect(await resolvePhoneLinePool({ line: LINE, voice })).toEqual({ kind: "pays" });
  });

  it("refuses a pool with Live calls turned off, though it has an account that could listen", async () => {
    writePool("reception", {
      accountOrder: ["anthropic:reception", "openai:default"],
      disabledKinds: { "live-voice": true },
    });
    const voice = { cfg: {}, listeningProvider: "openai", speaking: false };
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception", voice })).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("can listen to calls"),
    });
  });

  it("reads Default's own Live calls switch for a line that names no pool", async () => {
    writePool("default", {
      accountOrder: ["anthropic:default", "openai:default"],
      disabledKinds: { "live-voice": true },
    });
    const asks = { cfg: {}, listeningProvider: "openai", speaking: false };
    expect(await resolvePhoneLinePool({ line: LINE, voice: asks })).toMatchObject({ kind: "refused", pool: "default" });
  });

  it("refuses a pool with Spoken replies turned off, and takes one whose account may speak", async () => {
    const accountOrder = ["anthropic:reception", "openai:default"];
    const asks = { cfg: {}, listeningProvider: "openai", speaking: true };
    writePool("reception", { accountOrder });
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception", voice: asks })).toMatchObject({
      kind: "pays",
    });
    writePool("reception", { accountOrder, disabledKinds: { "spoken-replies": true } });
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception", voice: asks })).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("can speak on calls"),
    });
  });

  it("refuses the call and tells the operator when the check itself fails", async () => {
    const voice = {
      cfg: {},
      speaking: false,
      get listeningProvider(): string {
        throw new Error("unreadable");
      },
    };
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception", voice })).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("couldn't be checked"),
    });
    await notices(1);
  });

  it("refuses a pool with no accounts", async () => {
    writePool("reception", { accountOrder: [] });
    expect(await resolvePhoneLinePool({ line: LINE, poolId: "reception" })).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("no accounts"),
    });
  });

  it("tells the operator again after an hour, and on the next call when the notice could not be sent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    deleteAccountPool("reception");
    const ask = () => resolvePhoneLinePool({ line: LINE, poolId: "reception" });
    notifyOperator.mockRejectedValueOnce(new Error("no channel"));
    await ask();
    await notices(1);
    await vi.waitFor(async () => {
      await ask();
      expect(notifyOperator).toHaveBeenCalledTimes(2);
    });
    await ask();
    expect(notifyOperator).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    await ask();
    await notices(3);
  });
});

describe("settlePhoneLinePool", () => {
  const CALLER = "voice:15550001111";
  const settle = (over: { poolId?: string; sessionKey?: string } = {}) =>
    settlePhoneLinePool({ line: LINE, sessionKey: CALLER, ...over });

  function website(pools: { defaultPoolId?: string; allowedPools?: string[] }): string {
    const { id } = createProject({ name: "Website", ...pools });
    setSessionProjectId(CALLER, id);
    return id;
  }

  /** A stored list that is no list of pool ids: the project's pools can't be read. */
  const storeAllowedPools = (projectId: string, json: string | null) =>
    getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?").run(json, projectId);

  beforeEach(() => {
    vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
    writePool("studio");
  });

  it("keeps the pool the line names, also where the project doesn't allow it", async () => {
    website({ defaultPoolId: "studio", allowedPools: ["studio"] });
    expect(await settle({ poolId: "reception" })).toEqual({ kind: "settled", poolId: "reception" });
  });

  it("is the pool of the project the call's chat is in, for a line that names none", async () => {
    const id = website({ defaultPoolId: "studio" });
    expect(await settle()).toEqual({ kind: "settled", poolId: "studio", project: { id, name: "Website" } });
  });

  it("is the first pool the project allows when it has no default pool", async () => {
    website({ allowedPools: ["reception", "studio"] });
    expect(await settle()).toMatchObject({ kind: "settled", poolId: "reception" });
  });

  it("is Default Project's pool for a caller with no chat yet, or with no number", async () => {
    updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "studio" });
    const settled = { kind: "settled", poolId: "studio", project: { id: DEFAULT_PROJECT_ID } };
    expect(await settle()).toMatchObject(settled);
    expect(await settle({ sessionKey: undefined })).toMatchObject(settled);
  });

  it("reads the project under the key the call runs under, not its canonical one", async () => {
    const { id } = createProject({ name: "Elsewhere", defaultPoolId: "studio" });
    setSessionProjectId(`agent:main:${CALLER}`, id);
    expect(await settle()).toMatchObject({ kind: "settled", project: { id: DEFAULT_PROJECT_ID } });
  });

  it("names no pool where the project has none set, whatever the agent's own pool, so Default pays", async () => {
    writeAgentPool("main", "reception", 1);
    const settled = await settle();
    expect(settled).toMatchObject({ kind: "settled", project: { id: DEFAULT_PROJECT_ID } });
    expect(settled).not.toHaveProperty("poolId");
    expect(await resolvePhoneLinePool({ line: LINE })).toEqual({ kind: "pays" });
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("settles once the project's pools can be read again", async () => {
    const id = website({ defaultPoolId: "studio" });
    storeAllowedPools(id, '"damaged"');
    const asked = settle();
    storeAllowedPools(id, null);
    expect(await asked).toMatchObject({ kind: "settled", poolId: "studio" });
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("refuses the call when the project's pools can't be read, and names the line, the project and both fixes", async () => {
    storeAllowedPools(website({ defaultPoolId: "studio" }), '"damaged"');
    expect(phoneLinePoolNow({ sessionKey: CALLER })).toBeUndefined();
    expect(await settle()).toEqual({
      kind: "refused",
      line: LINE,
      project: "Website",
      reason: "The project's account pools couldn't be read.",
    });
    const [message] = await notices(1);
    expect(message).toContain(LINE);
    expect(message).toContain("(Website)");
    expect(message).toContain("the project's Account pools");
    expect(message).toContain("responsePoolId");
  }, 15_000);

  it("names the project and both fixes when the project's pool can't pay, and asks no other pool", async () => {
    website({ defaultPoolId: "studio" });
    writePool("studio", { accountOrder: [] });
    const settled = await settle();
    if (settled.kind !== "settled") {
      throw new Error("not settled");
    }
    const { poolId, project } = settled;
    expect(await resolvePhoneLinePool({ line: LINE, poolId, project })).toMatchObject({
      kind: "refused",
      pool: "studio",
      project: "Website",
    });
    const [message] = await notices(1);
    expect(message).toContain('"studio"');
    expect(message).toContain("(Website)");
    expect(message).toContain("the project's Account pools");
    expect(message).toContain("responsePoolId");
  });
});

describe("phoneLinePoolRefusalAfterNoAnswer", () => {
  const ask = (provider: string, poolId?: string) =>
    phoneLinePoolRefusalAfterNoAnswer({
      line: LINE,
      ...(poolId ? { poolId } : {}),
      cfg: {},
      agentDir: dir,
      provider,
      model: "test-model",
    });

  it("names the line's pool when it has no account for the model", async () => {
    expect(ask("openai", "reception")).toMatchObject({
      kind: "refused",
      pool: "reception",
      reason: expect.stringContaining('"Reception" has no account that calls may use'),
    });
    await notices(1);
  });

  it("is no refusal when the pool has an account for the model: something else went wrong", () => {
    expect(ask("anthropic", "reception")).toBeUndefined();
    expect(ask("openai")).toBeUndefined();
    expect(notifyOperator).not.toHaveBeenCalled();
  });

  it("says the pools can't be read for a line that names no pool", async () => {
    makePoolsUnreadable();
    expect(ask("anthropic")).toMatchObject({ kind: "refused", pool: "default" });
    await notices(1);
  });
});
