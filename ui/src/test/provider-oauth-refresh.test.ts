import { describe, expect, it } from "vitest";
import { buildOAuthRefreshRequest } from "@/components/settings/ProvidersSection";

describe("buildOAuthRefreshRequest", () => {
  it("targets the exact account profile shown by the provider row", () => {
    expect(buildOAuthRefreshRequest("openai-codex", "openai-codex:second")).toEqual({
      provider: "openai-codex",
      profileId: "openai-codex:second",
    });
  });
});
