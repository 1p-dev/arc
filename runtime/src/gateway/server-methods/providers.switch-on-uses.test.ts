/**
 * Allow on a use_for card (`switchOnAccountUses`) leaves the account exactly as the last step of adding it does when
 * the operator switches those uses on and presses Done (`providers.confirmPlaces` with the page's switches), on a
 * real auth profile store in a folder of its own: the same places, the step closed, a held use not named left off.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dirs = vi.hoisted(() => ({ agentDir: "" }));
vi.mock("../../agents/agent-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-paths.js")>()),
  resolvePlayerOneCodingAgentDir: () => dirs.agentDir,
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { switchOnAccountUses } = await import("./providers-places.js");
const { confirmAccountPlaces } = await import("../../agents/auth-profiles/account-place.js");
const { accountUsedFor } = await import("../../agents/auth-profiles/routability.js");
const { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } =
  await import("../../agents/auth-profiles/store.js");

const PROFILE = "openai:default";

function seed(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  // A key just added with its uses that can bill held: what the last step opens on.
  const store = {
    version: 1,
    profiles: { [PROFILE]: { type: "api_key", provider: "openai", key: "fixture-key" } }, // secret-scan-ok: inert fixture
    accountPlace: { [PROFILE]: "not_routable" },
    accountKindPlaces: {
      [PROFILE]: {
        places: { transcription: "not_routable", "image-generation": "not_routable", embedding: "not_routable" },
        stepOpenAt: 1,
      },
    },
  };
  fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store));
  clearRuntimeAuthProfileStoreSnapshots();
}

function standing(dir: string) {
  const store = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
  return {
    stepOpen: store.accountKindPlaces?.[PROFILE]?.stepOpenAt !== undefined,
    rows: (accountUsedFor({ store, profileId: PROFILE }) ?? []).map((row) => ({ kind: row.kind, place: row.place })),
  };
}

let root = "";
const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
beforeEach(() => {
  // Each store in a folder of its own, not the one store of the process.
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "use-for-allow-"));
});
afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  if (savedSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Allow on the use_for card", () => {
  it("leaves the account as the last step's Done does with the same uses switched on", async () => {
    const viaStep = path.join(root, "step");
    const viaCard = path.join(root, "card");
    seed(viaStep);
    seed(viaCard);
    const before = standing(viaStep);
    expect(before.stepOpen).toBe(true);

    // The page: the switches start where the step puts them (held uses on, the rest where they stand); the operator
    // leaves transcription on, switches the other held uses off, and presses Done, which writes every row.
    const places = Object.fromEntries(
      before.rows.map((row) => [
        row.kind,
        row.kind === "transcription" || row.place === "routable" ? "routable" : "not_routable",
      ]),
    );
    await confirmAccountPlaces({ profileId: PROFILE, places, via: "add", agentDir: viaStep });

    dirs.agentDir = viaCard;
    expect(await switchOnAccountUses(PROFILE, ["transcription"], { phrase: "pay_per_use" })).toBe("ok");

    expect(standing(viaCard)).toEqual(standing(viaStep));
    expect(standing(viaCard).stepOpen).toBe(false);
    expect(standing(viaCard).rows.find((row) => row.kind === "transcription")?.place).toBe("routable");
    expect(standing(viaCard).rows.find((row) => row.kind === "image-generation")?.place).toBe("not_routable");
  });

  it("answers false and writes nothing for an account that is gone", async () => {
    dirs.agentDir = path.join(root, "gone");
    seed(dirs.agentDir);
    expect(await switchOnAccountUses("openai:other", ["transcription"])).toBe("gone");
    // The account billed otherwise than the card said: nothing is written, and the card says to ask again.
    expect(await switchOnAccountUses(PROFILE, ["transcription"], { phrase: "in_your_plan" })).toBe("changed");
    expect(standing(dirs.agentDir).stepOpen).toBe(true);
  });
});
