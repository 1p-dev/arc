import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { getKnownProvider, knownProvidersWithoutPlugin } from "../agents/providers/known-providers.js";
import { isKnownRole, type ModelRole as RoutingRole } from "../agents/routing/roles.js";
import {
  CURATED,
  curatedJudgementChain,
  curatedJudgementModelIdsForProvider,
  curatedJudgementOfferedModelIdsForProvider,
  curatedJudgementOptInRefs,
  type ModelRole as CatalogueRole,
} from "./curated-models.js";

// The role vocabulary exists twice: agents/routing/roles.ts owns it, and the
// catalogue keeps a dependency-free copy because it is re-exported through the
// plugin SDK. Adding `judgement` to one and not the other compiled in one
// direction only, so this pins them as the SAME union at type-check time.
type SameRoles = [CatalogueRole] extends [RoutingRole] ? ([RoutingRole] extends [CatalogueRole] ? true : never) : never;
const roleVocabulariesMatch: SameRoles = true;

const judgementRows = Object.values(CURATED)
  .flat()
  .filter((row) => row.capabilities?.judgement === "native");

describe("judgment models in the curated catalogue", () => {
  it("knows judgement as a role, in both copies of the vocabulary", () => {
    expect(isKnownRole("judgement")).toBe(true);
    expect(roleVocabulariesMatch).toBe(true);
  });

  it("offers at least one judgment row, and every one of them can never chat", () => {
    expect(judgementRows.length).toBeGreaterThan(0);
    for (const row of judgementRows) {
      const ref = `${row.provider}/${row.id}`;
      // No `api` is what keeps a row out of the chat dispatch registry; the two
      // grades are what keep it out of every chat picker and routing default.
      expect(row.api, `${ref} must not be chat-dispatchable`).toBeUndefined();
      expect(row.capabilities?.chat, ref).toBe("unsupported");
      expect(row.capabilities?.["tool-use"], ref).toBe("unsupported");
      expect(row.capabilities?.agentic, ref).toBe("limited");
      expect(row.recommended, `${ref} must never lead an implicit routing default`).not.toBe(true);
    }
  });

  it("names a pinned version, never a moving alias", () => {
    // Customers tune thresholds against one model. `jev-latest` and
    // `jev-preview` move under them, so a curated row is always a version.
    for (const row of judgementRows) {
      expect(row.id).not.toMatch(/latest|preview/);
    }
  });

  it("yields one judgment model per provider, in catalogue group order", () => {
    const chain = curatedJudgementChain();
    expect(chain.length).toBeGreaterThan(0);
    const providers = chain.map((ref) => ref.slice(0, ref.indexOf("/")));
    expect(new Set(providers).size).toBe(providers.length);
    const groupOrder = Object.values(CURATED)
      .map((rows) => rows[0]?.provider)
      .filter((provider): provider is string => Boolean(provider));
    expect(providers).toEqual(providers.slice().toSorted((a, b) => groupOrder.indexOf(a) - groupOrder.indexOf(b)));
  });

  it("lists a provider's judgment ids from the catalogue, so an adapter never keeps its own copy", () => {
    for (const provider of new Set(judgementRows.map((row) => row.provider))) {
      expect(curatedJudgementModelIdsForProvider(provider)).toEqual(
        judgementRows.filter((row) => row.provider === provider).map((row) => row.id),
      );
    }
    const withoutJudgement = realCatalogue.providers().find((id) => !judgementRows.some((row) => row.provider === id));
    expect(withoutJudgement).toBeDefined();
    expect(curatedJudgementModelIdsForProvider(withoutJudgement ?? "")).toEqual([]);
  });

  it("offers chat models graded judgement-limited as opt-ins, kept out of the chain and the ids search ranking trusts", () => {
    const limited = Object.values(CURATED)
      .flat()
      .filter((row) => row.capabilities?.judgement === "limited");
    expect(limited.length).toBeGreaterThan(0);
    expect(curatedJudgementOptInRefs()).toEqual(limited.map((row) => `${row.provider}/${row.id}`));
    for (const row of limited) {
      const ref = `${row.provider}/${row.id}`;
      // A chat model: an opt-in must stay dispatchable to chat, since its id is shared with the chat row.
      expect(row.api, `${ref} is a chat model`).toBeDefined();
      expect(curatedJudgementChain(), ref).not.toContain(ref);
      // Search ranking treats an id in this list as a judgement model, so an opt-in must not be in it.
      expect(curatedJudgementModelIdsForProvider(row.provider), ref).not.toContain(row.id);
      expect(curatedJudgementOfferedModelIdsForProvider(row.provider), ref).toContain(row.id);
    }
  });

  it("lists a plugin-less judgment provider for the agent providers tool, once", () => {
    // `providers.available` is built from provider plugins and the agent tool
    // refuses any id missing from it. TypeSafe is runtime-native, so without
    // this row "add my TypeSafe key" in chat answers unknown_provider.
    expect(knownProvidersWithoutPlugin(new Set())).toContainEqual({
      id: "typesafe",
      label: "TypeSafe",
      authKinds: ["api_key"],
      connectableByAgent: true,
      baseUrl: "https://api.typesafe.ai/v1",
    });
    // A plugin that already listed the id wins: never listed twice.
    expect(knownProvidersWithoutPlugin(new Set(["typesafe"])).map((row) => row.id)).not.toContain("typesafe");
    // Providers that have plugins declare nothing here and are never invented.
    expect(knownProvidersWithoutPlugin(new Set()).map((row) => row.id)).not.toContain("anthropic");
  });

  it("connects every judgment provider as a curated built-in with discovery off", () => {
    // TypeSafe's GET /v1/models lists the moving aliases only, so a live scan
    // would replace the pinned row with exactly the ids we refuse to curate.
    for (const provider of new Set(judgementRows.map((row) => row.provider))) {
      const known = getKnownProvider(provider);
      expect(known, `${provider} needs a KNOWN_PROVIDERS entry to be connectable`).toBeDefined();
      expect(known?.curated).toBe(true);
    }
  });
});
