/** @vitest-environment jsdom */

// Advanced Routing's rule rows and the simulator name a chain as the router
// does (`provider/model`, a bare id, a level on either), and each entry carries
// the kind of account behind its provider: "API", "Subscription" or
// "Included". Fixture providers and models only.

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChainRefs } from "@/components/settings/RoutingSection";
import { chainEntryProvider } from "@/lib/providerAccountKind";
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
