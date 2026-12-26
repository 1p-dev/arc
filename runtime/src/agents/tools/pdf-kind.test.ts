/**
 * Reading PDFs is a kind of its own (routing experience, lane 3): the `pdf`
 * tool's chain became the Reading PDFs list, judged as every kind's rows are.
 * The real catalogue, with the connections and the account store handed in.
 */
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { curatedMediaFallbackChain, curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveApiKeyForProvider } from "../model-auth.js";
import type { KindStoredLists } from "../routing/kind-resolver.js";
import { pdfReadingKindOrder } from "./pdf-kind.js";

const NONE: KindStoredLists = { routable: [], notRoutable: [] };
const HOUR = 60 * 60 * 1000;

function order(params: {
  connected: string[];
  authStore: AuthProfileStore;
  stored?: KindStoredLists;
  cfg?: PlayerOneConfig;
}) {
  return pdfReadingKindOrder({
    cfg: params.cfg ?? {},
    agentDir: "/tmp/agent",
    authStore: params.authStore,
    sources: { stored: () => params.stored ?? NONE, providerOrder: () => [], ignored: () => new Set() },
    blockOf: (provider) => (params.connected.includes(provider) ? undefined : "not-connected"),
  });
}

const chainRow = (provider: string) =>
  curatedMediaFallbackChain("document").find((ref) => ref.startsWith(`${provider}/`)) as string;

const store = (profiles: Record<string, unknown>, extra: Partial<AuthProfileStore> = {}): AuthProfileStore =>
  ({ version: 1, profiles, ...extra }) as unknown as AuthProfileStore;

const key = (provider: string) => ({ type: "api_key", provider, key: `${provider}-fixture` }); // secret-scan-ok: inert fixture
const plan = (provider: string) => ({ type: "token", provider, token: "plan-fixture", expires: Date.now() + HOUR }); // secret-scan-ok: inert fixture

describe("the Reading PDFs list", () => {
  it("is the chain the tool read by: each provider's leading reader, a native reader first, the others offered", () => {
    const answer = order({ connected: ["anthropic", "openai"], authStore: store({}) });
    expect(answer.candidates[0]?.key).toBe(chainRow("anthropic"));
    expect(answer.candidates.map((row) => row.key)).toEqual(
      expect.arrayContaining([chainRow("anthropic"), chainRow("openai")]),
    );
    // A provider's other readers wait in the lower list until the operator moves one up.
    expect(answer.notRoutable.some((state) => state.row.provider === "anthropic")).toBe(true);
    expect(answer.customised).toBe(false);
  });

  it("puts what the operator placed first: the PDF setting the upgrade carried", () => {
    const answer = order({
      connected: ["anthropic", "openai"],
      authStore: store({}),
      stored: { routable: [chainRow("openai")], notRoutable: [] },
    });
    expect(answer.candidates[0]?.key).toBe(chainRow("openai"));
  });

  it("reads a PDF on the plan when a key kept out of reading PDFs sits beside it", () => {
    const accounts = store(
      { "anthropic:max": plan("anthropic"), "openai:key": key("openai") },
      { accountKindPlaces: { "openai:key": { places: { "pdf-reading": "not_routable" } } } },
    );
    const answer = order({ connected: ["anthropic", "openai"], authStore: accounts });
    expect(answer.candidates.map((row) => row.provider)).toEqual(["anthropic"]);
    expect(answer.notRoutable.find((state) => state.row.key === chainRow("openai"))).toMatchObject({
      kept: { drop: "account_not_routable" },
      decidedBy: "account",
    });
    // An allowed model on the key waits for the operator's OK while the key bills and was never allowed for reading
    // PDFs (Frank, 2026-11-16), and is read on it once the key is.
    const stored = { routable: [], notRoutable: [], allowed: [chainRow("openai")] };
    const held = order({ connected: ["anthropic", "openai"], authStore: accounts, stored });
    expect(held.candidates.map((row) => row.provider)).toEqual(["anthropic"]);
    expect(held.notRoutable.find((state) => state.row.key === chainRow("openai"))).toMatchObject({ needsOk: true });
    const placed = store(
      { "anthropic:max": plan("anthropic"), "openai:key": key("openai") },
      { accountKindPlaces: { "openai:key": { places: { "pdf-reading": "routable" } } } },
    );
    const allowed = order({ connected: ["anthropic", "openai"], authStore: placed, stored });
    expect(allowed.candidates.map((row) => row.provider)).toEqual(expect.arrayContaining(["anthropic", "openai"]));
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "takes the plan's account, never the key kept out beside it on the same provider",
    async () => {
      const accounts = store(
        { "anthropic:key": key("anthropic"), "anthropic:max": plan("anthropic") },
        { accountKindPlaces: { "anthropic:key": { places: { "pdf-reading": "not_routable" } } } },
      );
      const answer = order({ connected: ["anthropic"], authStore: accounts });
      expect(answer.candidates[0]?.key).toBe(chainRow("anthropic"));
      const auth = await resolveApiKeyForProvider({
        provider: "anthropic",
        store: accounts,
        routableFor: "pdf-reading",
      });
      expect(auth.profileId).toBe("anthropic:max");
    },
  );

  it("offers a declared model marked for picking by hand only, and reads with it once the operator places it", () => {
    const byHand = realCatalogue.where("a manualOnly model that reads images", (row) =>
      Boolean(row.manualOnly && row.input.includes("image")),
    );
    const cfg = {
      agents: { defaults: { model: { primary: "acme/text-1" } } },
      models: {
        providers: {
          acme: {
            baseUrl: "https://example.com",
            models: [
              { id: "by-hand-1", input: ["text", "image"], canonicalRef: byHand.ref },
              { id: "vision-1", input: ["text", "image"] },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    const connected = ["acme"];
    const automatic = order({ connected, authStore: store({}), cfg });
    expect(automatic.candidates.map((row) => row.key)).toEqual(["acme/vision-1"]);
    expect(automatic.notRoutable.map((state) => state.row.key)).toContain("acme/by-hand-1");
    const placed = order({
      connected,
      authStore: store({}),
      cfg,
      stored: { routable: ["acme/by-hand-1"], notRoutable: [] },
    });
    expect(placed.candidates.map((row) => row.key)).toEqual(["acme/by-hand-1", "acme/vision-1"]);
  });

  it("keeps a reader written by hand that is held only by its off switch, turned off", () => {
    const answer = order({
      connected: ["anthropic"],
      authStore: store({}),
      stored: { routable: [], notRoutable: [], off: ["anthropic/a-private-reader"] },
    });
    expect(answer.off.map((state) => state.row.key)).toEqual(["anthropic/a-private-reader"]);
  });

  it("leads openai-codex and openai with their recommended model, not an array-first non-recommended row", () => {
    const codexRows = curatedRowsForProvider("openai-codex").filter((row) => row.api && row.input.includes("image"));
    const codexRecommended = codexRows.find((row) => row.recommended === true)!;
    const codexNonRecommended = codexRows.find((row) => !row.recommended)!;
    expect(codexRecommended).toBeDefined();
    expect(codexNonRecommended).toBeDefined();

    const codex = order({
      connected: ["openai-codex"],
      authStore: store({ "openai-codex:default": plan("openai-codex") }),
    });
    expect(codex.candidates.map((row) => row.key)).toEqual([`openai-codex/${codexRecommended.id}`]);
    expect(codex.notRoutable.some((state) => state.row.key === `openai-codex/${codexNonRecommended.id}`)).toBe(true);

    const openaiRecommended = curatedRowsForProvider("openai").find(
      (row) => row.api && row.input.includes("image") && row.recommended === true,
    )!;
    expect(openaiRecommended).toBeDefined();
    const openai = order({ connected: ["openai"], authStore: store({ "openai:default": key("openai") }) });
    expect(openai.candidates.map((row) => row.key)).toEqual([`openai/${openaiRecommended.id}`]);
  });
});
