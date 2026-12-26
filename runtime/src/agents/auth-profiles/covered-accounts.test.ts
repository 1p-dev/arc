import { expect, it } from "vitest";
import { coveredAccounts } from "./covered-accounts.js";
import type { AuthProfileStore } from "./types.js";

it("labels an account a yes covers with the operator's name for it, else its provider and kind, never an email", () => {
  const key = (displayName?: string) => ({
    type: "api_key",
    provider: "my-router",
    key: "fixture-key", // secret-scan-ok: inert fixture
    ...(displayName ? { metadata: { displayName } } : {}),
  });
  const store = {
    version: 1,
    profiles: {
      "my-router:one": key("Studio router"),
      "my-router:two": key(),
      "my-router:three": key("sam@example.com"),
    },
  } as AuthProfileStore;
  expect(coveredAccounts(store, Object.keys(store.profiles))).toEqual([
    { id: "my-router:one", label: "Studio router" },
    { id: "my-router:two", label: "my-router (API key)" },
    { id: "my-router:three", label: "my-router (API key)" },
  ]);
});
