import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { clearModelAccountRefusals, noteModelServedByAccount } from "../../canon/model-account-refusal.js";
import { recommendedModelForProvider } from "../../catalog/curated-models.js";
import { harnessArcDefaultModel } from "./default-model.js";
import { harnessPoolList, type HarnessPoolRecord } from "./list.js";

// The model a harness agent on Arc's account is made with when it is given none and its harness brings none of its own
// (instance.example.com, 21 Nov: an agent with no model, a Claude sign-in in its list and a signed-out one beside it, was started
// on its harness's own login). The first its account list can serve, in the list's order, an account out of its pool
// skipped.

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const signIn = (provider: string) => ({ type: "oauth", provider, access: "tok", refresh: "r", expires: NOW + HOUR });

function store(profiles: Record<string, unknown>, extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return { version: 1, profiles, ...extra } as unknown as AuthProfileStore;
}

const FLAGSHIP = recommendedModelForProvider("anthropic") ?? "claude-opus-5-5";
const SERVED = [
  { model: { provider: "anthropic", id: "claude-a-older" } },
  { model: { provider: "anthropic", id: FLAGSHIP } },
  { model: { provider: "openai-codex", id: "gpt-5.5" } },
];

async function choose(params: {
  s: AuthProfileStore;
  record: HarnessPoolRecord;
  among?: string[];
  providers?: string[];
  served?: typeof SERVED;
}) {
  return await harnessArcDefaultModel({
    harness: "opencode",
    store: params.s,
    now: NOW,
    ...(params.among ? { among: params.among } : {}),
    readProviders: () => params.providers ?? [],
    readList: (name, st) =>
      harnessPoolList({ harness: name, record: params.record, store: st, familyHarnessesOf: () => [] }),
    listServed: async () => params.served ?? SERVED,
  });
}

describe("the model a harness with no model of its own is made with on Arc's account", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is the flagship of the first account's provider in its list, as Arc's endpoint serves it",
    async () => {
      const s = store({ "anthropic:d2": signIn("anthropic"), "openai-codex:c1": signIn("openai-codex") });
      const record = { accounts: [{ profileId: "anthropic:d2" }, { profileId: "openai-codex:c1" }] };
      // The account served the flagship: a flagship that took the default in this build waits for that (served-models).
      noteModelServedByAccount({ provider: "anthropic", modelId: FLAGSHIP, profileId: "anthropic:d2" });
      try {
        expect(await choose({ s, record })).toEqual({ own: false, model: `anthropic/${FLAGSHIP}` });
      } finally {
        clearModelAccountRefusals();
      }
    },
  );

  it("skips an account out of its pool, as a parked or signed-out one is, for the next one in the list", async () => {
    const s = store({ "anthropic:d3": signIn("anthropic"), "openai-codex:c1": signIn("openai-codex") }, {
      operatorDisabled: { "anthropic:d3": { setAt: NOW - HOUR } },
    } as Partial<AuthProfileStore>);
    const record = { accounts: [{ profileId: "anthropic:d3" }, { profileId: "openai-codex:c1" }] };
    expect(await choose({ s, record })).toEqual({ own: false, model: "openai-codex/gpt-5.5" });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is the provider's first served model when its flagship is not served",
    async () => {
      const s = store({ "anthropic:d2": signIn("anthropic") });
      const chosen = await choose({
        s,
        record: { accounts: [{ profileId: "anthropic:d2" }] },
        served: [{ model: { provider: "anthropic", id: "claude-a-older" } }],
      });
      expect(chosen).toEqual({ own: false, model: "anthropic/claude-a-older" });
    },
  );

  it("is the first of the models named for the agent that an account in its list serves", async () => {
    const s = store({ "openai-codex:c1": signIn("openai-codex") });
    const chosen = await choose({
      s,
      record: { accounts: [{ profileId: "openai-codex:c1" }] },
      among: [`anthropic/${FLAGSHIP}`, "openai-codex/gpt-5.5"],
    });
    expect(chosen).toEqual({ own: false, model: "openai-codex/gpt-5.5" });
  });

  it("is none when its list holds no account, or none whose provider Arc's endpoint serves", async () => {
    expect(await choose({ s: store({}), record: { accounts: [] } })).toEqual({ own: false });
    const s = store({ "anthropic:d2": signIn("anthropic") });
    expect(await choose({ s, record: { accounts: [{ profileId: "anthropic:d2" }] }, served: [] })).toEqual({
      own: false,
    });
  });

  it("is not looked for when the harness brings a model, its family's or its rule's", async () => {
    expect(await choose({ s: store({}), record: { accounts: [] }, providers: ["anthropic"] })).toEqual({ own: true });
  });

  it("skips manualOnly rows in default fallback while still honouring explicit among selections", async () => {
    const manual = realCatalogue.where(
      "a manualOnly row on openai-codex",
      (row) => row.provider === "openai-codex" && row.manualOnly === true,
    );
    const s = store({ "openai-codex:c1": signIn("openai-codex") });
    const record = { accounts: [{ profileId: "openai-codex:c1" }] };
    const skipped = await choose({
      s,
      record,
      served: [
        { model: { provider: manual.provider, id: manual.id } },
        { model: { provider: "openai-codex", id: "gpt-5.5" } },
      ],
    });
    expect(skipped).toEqual({ own: false, model: "openai-codex/gpt-5.5" });

    const onlyManual = await choose({
      s,
      record,
      served: [{ model: { provider: manual.provider, id: manual.id } }],
    });
    expect(onlyManual).toEqual({ own: false });

    const explicitAmong = await choose({
      s,
      record,
      among: [manual.ref],
      served: [{ model: { provider: manual.provider, id: manual.id } }],
    });
    expect(explicitAmong).toEqual({ own: false, model: manual.ref });
  });
});
