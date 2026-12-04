import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The Admin pages drawn by `pages/Settings.tsx` (Accounts, the model pages,
 * Development Testing) show nothing of the chat index, so they ask nothing of
 * it: the index's status and session stats are read by the Chat Index page
 * (`pages/admin/AdminSearch.tsx`) alone. Settings had asked for both on every
 * page it drew after Runtime and Chat Index moved out. Branding is its own
 * page too (`pages/admin/AdminSite.tsx`), with its own assist definition, so
 * Settings keeps no Branding definition describing other pages' controls.
 */

const settings = readFileSync("src/pages/Settings.tsx", "utf8");

describe("the Settings surface", () => {
  it("reads nothing of the chat index", () => {
    expect(settings).not.toMatch(/getSearchIndexerStatus|getSessionIndexStats|reindexSearchFull|reindexSessions/);
    expect(settings).not.toMatch(/useJobsApi/);
  });

  it("keeps no Branding assist definition of its own", () => {
    expect(settings).not.toMatch(/id: "admin-site"/);
    expect(settings).not.toMatch(/Restart Runtime|Flush Caches/);
  });

  it("imports no individual Admin tab bodies so each route bundles only its own tab", () => {
    expect(settings).not.toMatch(
      /ProvidersSection|MemoryAccountsSection|ProviderStatusBar|RoutingSection|MemoryModelsSection|DecisionModelsSection|DevelopmentTestingSection|provider-add-trigger/,
    );
  });
});
