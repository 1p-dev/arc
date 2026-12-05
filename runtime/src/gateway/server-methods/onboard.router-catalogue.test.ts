import { describe, expect, it } from "vitest";
import type { OnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import { withCatalogueAccounts } from "./onboard.js";

type Row = OnboardStatus["providers"][number];

function routerRow(prefix: string, type: string): Row {
  return {
    id: `cliproxy:${prefix}`,
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    providerSwitchedOff: false,
    routerAccount: {
      prefix,
      ref: `ref-${prefix}`,
      type,
      from: "cliproxy:default",
    },
  };
}

describe("withCatalogueAccounts for derived router accounts", () => {
  it("attaches only catalogueLinks and { termsNote } from the mapped upstream provider and never touches billing or plan flags", () => {
    const routerOwn: Row = {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      providerSwitchedOff: false,
      routerType: "cliproxy",
    };
    const input: Row[] = [
      routerOwn,
      routerRow("a1", "claude"),
      routerRow("a2", "antigravity"),
      routerRow("a3", "gemini"),
      routerRow("a4", "codex"),
      routerRow("a5", "xai"),
      routerRow("a6", "grok"),
      routerRow("a7", "kimi"),
      routerRow("a8", "openai-compatibility"),
    ];

    const rows = new Map(
      withCatalogueAccounts({ hasCredentials: true, sources: [], providers: input }).providers.map((row) => [
        row.id,
        row,
      ]),
    );

    expect(rows.get("cliproxy:a1")?.catalogueLinks?.status).toBe("https://status.claude.com/");
    expect(rows.get("cliproxy:a2")?.catalogueLinks?.status).toBe("https://aistudio.google.com/status");
    expect(rows.get("cliproxy:a3")?.catalogueLinks?.status).toBe("https://aistudio.google.com/status");
    expect(rows.get("cliproxy:a4")?.catalogueLinks?.status).toBe("https://status.openai.com/");
    expect(rows.get("cliproxy:a5")?.catalogueLinks?.status).toBe("https://status.x.ai/");
    expect(rows.get("cliproxy:a6")?.catalogueLinks?.status).toBe("https://status.x.ai/");

    // Kimi has both catalogueLinks and account.termsNote; only { termsNote } may be attached (never billingNote/plan/agentUseDefault).
    const kimi = rows.get("cliproxy:a7");
    expect(kimi?.catalogueLinks?.terms).toBeTruthy();
    expect(kimi?.catalogueAccount).toEqual({
      termsNote: expect.stringContaining("Kimi Code"),
    });
    expect(Object.keys(kimi?.catalogueAccount ?? {})).toEqual(["termsNote"]);

    // None of the derived rows may ever inherit catalogueBilling, catalogueIncluded, accountPlan, or catalogueKinds.
    for (const id of [
      "cliproxy:a1",
      "cliproxy:a2",
      "cliproxy:a3",
      "cliproxy:a4",
      "cliproxy:a5",
      "cliproxy:a6",
      "cliproxy:a7",
    ]) {
      const row = rows.get(id)!;
      expect(row).not.toHaveProperty("catalogueBilling");
      expect(row).not.toHaveProperty("catalogueIncluded");
      expect(row).not.toHaveProperty("accountPlan");
      expect(row).not.toHaveProperty("catalogueKinds");
      if (row.catalogueAccount) {
        expect(Object.keys(row.catalogueAccount)).toEqual(["termsNote"]);
      }
    }

    // Unmapped / generic OpenAI-compatible router accounts and the router's own row remain untouched.
    expect(rows.get("cliproxy:a8")).not.toHaveProperty("catalogueLinks");
    expect(rows.get("cliproxy:a8")).not.toHaveProperty("catalogueAccount");
    expect(rows.get("cliproxy:default")).not.toHaveProperty("catalogueLinks");
    expect(rows.get("cliproxy:default")).not.toHaveProperty("catalogueAccount");
  });

  it("emits catalogueLinks and catalogueAccount.termsNote for unified google-antigravity and google accounts", () => {
    const input: Row[] = [
      {
        id: "google-antigravity:via:cliproxy:a8",
        provider: "google-antigravity",
        source: "profile",
        type: "oauth",
        providerSwitchedOff: false,
      },
      {
        id: "google:default",
        provider: "google",
        source: "profile",
        type: "api_key",
        providerSwitchedOff: false,
      },
    ];
    const rows = new Map(
      withCatalogueAccounts({ hasCredentials: true, sources: [], providers: input }).providers.map((row) => [
        row.id,
        row,
      ]),
    );

    const ag = rows.get("google-antigravity:via:cliproxy:a8");
    expect(ag?.catalogueLinks?.status).toBe("https://aistudio.google.com/status");
    expect(ag?.catalogueLinks?.docs).toBe("https://antigravity.google/docs");
    expect(ag?.catalogueLinks?.terms).toBe("https://antigravity.google/terms");
    expect(ag?.catalogueAccount?.termsNote).toContain("Google's Antigravity terms");

    const gemini = rows.get("google:default");
    expect(gemini?.catalogueLinks?.status).toBe("https://aistudio.google.com/status");
    expect(gemini?.catalogueLinks?.docs).toBe("https://aistudio.google.com/api-reference");
  });
});
