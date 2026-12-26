import { describe, expect, it } from "vitest";
import { ROUTING_PREDICATE_PROVIDERS } from "../routing/providers.js";
import { createRoutingTool } from "./routing.js";

describe("the routing tool's text on a rule's conditions", () => {
  it("names every kind of condition a rule takes", () => {
    const { parameters } = createRoutingTool({ sessionKey: "agent:main:chat-1" });
    const text = parameters.properties.when.items.properties.provider.description;
    const named = text
      .replace(/^Condition kind: /, "")
      .replace(/\.$/, "")
      .split(/, (?:or )?/);
    expect(named.toSorted()).toEqual(Object.keys(ROUTING_PREDICATE_PROVIDERS).toSorted());
  });
});
