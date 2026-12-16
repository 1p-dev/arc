/**
 * The decision model follows the chat's account pool: a turn on G1 whose pool holds none of a decision provider's
 * accounts is refused with the seam's sentence (the account and the pool), so the chain moves on or the caller's own
 * fallback runs; it never takes a Default-only account. Every case for `g1` and for Default Pool.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import * as poolFenceSeen from "../agents/routing/pool-fence-seen.js";
import * as poolsStore from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { judgementAccountFor } from "./service.js";

const LEAD = "player-one-fixture-judge-a";
const INSIDE = { unattended: false, outside: false };

describe("the account a judgement call uses follows the turn's pool", () => {
  let root = "";
  let agentDir = "";
  let previousSingleStore: string | undefined;

  const writePool = (id: string, name: string, accountOrder: string[]) =>
    poolsStore.writeAccountPool({
      id,
      name,
      isDefault: id === "default",
      accountOrder,
      strategy: { kind: "inherit" },
    });

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-pool-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          [`${LEAD}:default`]: { type: "api_key", provider: LEAD, key: "fixture-key-default" },
          [`${LEAD}:g1`]: { type: "api_key", provider: LEAD, key: "fixture-key-g1" },
        },
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("uses the account of the chat's own pool, from the run's scope", () => {
    writePool("default", "Default Pool", [`${LEAD}:default`]);
    writePool("g1", "G1", [`${LEAD}:g1`]);
    const inPool = (poolId: string) =>
      runInTurnUseScope({ ...INSIDE, poolId }, () => judgementAccountFor(LEAD, { agentDir, kind: "judgement" }));
    expect(inPool("g1")).toEqual({ usable: true, profileId: `${LEAD}:g1` });
    expect(inPool("default")).toEqual({ usable: true, profileId: `${LEAD}:default` });
  });

  it("is refused, naming the account and the pool, when the chat's pool holds none: never the other pool's", () => {
    writePool("default", "Default Pool", [`${LEAD}:default`]);
    writePool("g1", "G1", []);
    const g1 = runInTurnUseScope({ ...INSIDE, poolId: "g1" }, () =>
      judgementAccountFor(LEAD, { agentDir, kind: "judgement" }),
    );
    expect(g1).toMatchObject({ usable: false, reason: "accounts-refused-for-turn" });
    expect((g1 as { message: string }).message).toContain("G1");

    writePool("default", "Default Pool", []);
    writePool("g1", "G1", [`${LEAD}:g1`, `${LEAD}:default`]);
    const def = runInTurnUseScope({ ...INSIDE, poolId: "default" }, () =>
      judgementAccountFor(LEAD, { agentDir, kind: "judgement" }),
    );
    expect(def).toMatchObject({ usable: false, reason: "accounts-refused-for-turn" });
    expect((def as { message: string }).message).toContain("Default Pool");
  });
});
