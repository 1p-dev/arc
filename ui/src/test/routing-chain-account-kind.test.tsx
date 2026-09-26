/** @vitest-environment jsdom */

// Advanced Routing's rule rows and the simulator name a chain as the router
// does (`provider/model`, a bare id, a level on either), and each entry carries
// the kind of account behind its provider: "API", "Subscription" or
// "Included". Fixture providers and models only.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { ChainRefs } from "@/components/settings/RoutingSection";
import type { ProviderMeta } from "@/monitors/hooks";
import { chainEntryAccountKind, chainEntryProvider, splitEntryProfile } from "@/lib/providerAccountKind";
import { fixtureModel } from "@/test/helpers/models";

const METERED = fixtureModel("api-flagship");
const ALWAYS = fixtureModel("always-default");
const KINDS: Record<string, "api" | "subscription"> = { [METERED.provider]: "api", [ALWAYS.provider]: "subscription" };

describe("a routing chain's entries", () => {
  it("find their provider from the ref, a level aside, or from the connected model a bare id names", () => {
    const models = [METERED, ALWAYS];
    expect(chainEntryProvider(`${ALWAYS.provider}/${ALWAYS.id}`, models)).toBe(ALWAYS.provider);
    expect(chainEntryProvider(`${METERED.provider}/${METERED.id}[low]`, models)).toBe(METERED.provider);
    expect(chainEntryProvider(METERED.id, models)).toBe(METERED.provider);
    expect(chainEntryProvider("not-connected-anywhere", models)).toBeUndefined();
  });

  it("each carry their account's kind, in chain order", () => {
    const refs = [`${ALWAYS.provider}/${ALWAYS.id}`, `${METERED.provider}/${METERED.id}[low]`, "not-connected-anywhere"];
    const { container } = render(
      <span>
        <ChainRefs refs={refs} accountKindOf={(raw) => KINDS[chainEntryProvider(raw, [METERED, ALWAYS]) ?? ""]} />
      </span>,
    );
    expect([...container.querySelectorAll("[data-account-kind]")].map((label) => label.textContent)).toEqual([
      "Subscription",
      "API",
    ]);
    expect(container.textContent).toBe(
      `${refs[0]}Subscription → ${refs[1]}API → ${refs[2]}`,
    );
  });
});

// Anthropic's shape, on a fixture provider: a sign-in is the plan, an API key
// is per token. One account of each is connected, so the provider as a whole
// is a subscription.
const SIGN_IN_PLAN = fixtureModel("oauth-priced");
const BOTH_WAYS = { catalogueAccount: { plan: "oauth" }, catalogueBilling: { perToken: true, plan: true } };
const API_KEY_ID = `${SIGN_IN_PLAN.provider}:work`;
const SIGN_IN_ID = `${SIGN_IN_PLAN.provider}:max`;
const ROWS: ProviderMeta[] = [
  { id: API_KEY_ID, provider: SIGN_IN_PLAN.provider, source: "profile", type: "api_key", ...BOTH_WAYS },
  { id: SIGN_IN_ID, provider: SIGN_IN_PLAN.provider, source: "profile", type: "oauth", ...BOTH_WAYS },
];
const REF = `${SIGN_IN_PLAN.provider}/${SIGN_IN_PLAN.id}`;

describe("an entry pinned to one account", () => {
  it("splits its account off as the runtime does, a dated id's @ aside", () => {
    expect(splitEntryProfile(" fixture/model-a ")).toEqual({ model: "fixture/model-a" });
    expect(splitEntryProfile("fixture/model-a@work")).toEqual({ model: "fixture/model-a", profile: "work" });
    expect(splitEntryProfile("fixture/@cf/fixture/model-a")).toEqual({ model: "fixture/@cf/fixture/model-a" });
    expect(splitEntryProfile("fixture/@cf/fixture/model-a@cf:default")).toEqual({
      model: "fixture/@cf/fixture/model-a",
      profile: "cf:default",
    });
    expect(splitEntryProfile("fixture/foo@bar/baz")).toEqual({ model: "fixture/foo@bar/baz" });
    expect(splitEntryProfile("model-a@fixture-cli:test@example.com")).toEqual({
      model: "model-a",
      profile: "fixture-cli:test@example.com",
    });
    expect(splitEntryProfile("fixture/model-a@20251001")).toEqual({ model: "fixture/model-a@20251001" });
    expect(splitEntryProfile("fixture/model-a@20251001@work")).toEqual({
      model: "fixture/model-a@20251001",
      profile: "work",
    });
  });

  it("reads API when it names the provider's API key, though a sign-in makes the provider a subscription", () => {
    const context = { models: [SIGN_IN_PLAN], rows: ROWS };
    expect(chainEntryAccountKind(`${REF}@${API_KEY_ID}`, context)).toBe("api");
    expect(chainEntryAccountKind(`${REF}@${API_KEY_ID}[low]`, context)).toBe("api");
    expect(chainEntryAccountKind(`${REF}@${SIGN_IN_ID}`, context)).toBe("subscription");
    // Unpinned, the provider's kind; a profile no connected account has, the provider's too.
    expect(chainEntryAccountKind(REF, context)).toBe("subscription");
    expect(chainEntryAccountKind(`${REF}@${SIGN_IN_PLAN.provider}:gone`, context)).toBe("subscription");
    // A bare id pinned to the key finds its provider through the connected model.
    expect(chainEntryAccountKind(`${SIGN_IN_PLAN.id}@${API_KEY_ID}`, context)).toBe("api");
  });

  it("says API on the routing editor's row pinned to the API key, and Subscription on the one that is not", () => {
    render(
      <ModelRoutingEditor
        modelList={[`${REF}@${API_KEY_ID}`, REF]}
        onChange={vi.fn()}
        connectedModels={[SIGN_IN_PLAN]}
        connectedProviders={ROWS}
      />,
    );
    const rows = screen.getAllByRole("button", { name: / — model information$/ });
    expect(rows.map((row) => row.querySelector("[data-account-kind]")?.textContent)).toEqual(["API", "Subscription"]);
  });
});
