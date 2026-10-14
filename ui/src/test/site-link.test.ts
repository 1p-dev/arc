import { describe, expect, it } from "vitest";
import { isHostedSitePath, sitePathOf, workspaceFileTargetOf } from "@/lib/site-link";

describe("site-link", () => {
  const origins = ["https://player-one.test", "https://gw.player-one.test"];
  it("reads the runtime's paths, relative or on this site's origins, and nothing else", () => {
    expect(sitePathOf("/__files__/abc/", origins)).toBe("/__files__/abc/");
    expect(sitePathOf("https://gw.player-one.test/__files__/abc/index.html?x=1#top", origins)).toBe("/__files__/abc/index.html?x=1#top");
    expect(sitePathOf("https://elsewhere.test/__files__/abc/", origins)).toBeNull();
    expect(sitePathOf("/jobs/123", origins)).toBeNull();
    expect(sitePathOf("//evil.test/__files__/x", origins)).toBeNull();
    expect(sitePathOf("/__files__\\..\\x", origins)).toBeNull();
    expect(sitePathOf("javascript:alert(1)", origins)).toBeNull();
  });
  it("tells a hosted page and a workspace file apart", () => {
    expect(isHostedSitePath("/__files__/abc/")).toBe(true);
    expect(isHostedSitePath("/__files__/")).toBe(false);
    expect(workspaceFileTargetOf("/__jobs__/workspace-file?workspaceId=w&path=a%2Fb.html")).toEqual({ workspaceId: "w", path: "a/b.html" });
    expect(workspaceFileTargetOf("/__jobs__/workspace-file?workspaceId=w")).toBeNull();
    expect(workspaceFileTargetOf("/__jobs__/media-file?workspaceId=w&path=a")).toBeNull();
  });
});

describe("site-link: pages and downloads under /__files__ (review, 2026-10-14)", () => {
  it("opens a mount's page beside the chat, and leaves a served download to a browser tab", () => {
    expect(isHostedSitePath("/__files__/97d347d0bd3bae18f1b12869172f2169/")).toBe(true);
    expect(isHostedSitePath("/__files__/97d3/blog/")).toBe(true);
    expect(isHostedSitePath("/__files__/97d3/about.html")).toBe(true);
    expect(isHostedSitePath("/__files__/97d3/about")).toBe(true);
    expect(isHostedSitePath("/__files__/97d3")).toBe(true);
    expect(isHostedSitePath("/__files__/97d3/export.zip")).toBe(false);
    expect(isHostedSitePath("/__files__/97d3/data.csv?x=1")).toBe(false);
    expect(isHostedSitePath("/__files__/97d3/report.pdf")).toBe(false);
  });
  it("settles .. the way the runtime does before deciding", () => {
    expect(sitePathOf("/__files__/a/../../__jobs__/x", [])).toBe("/__jobs__/x");
    expect(sitePathOf("/__files__/a/%2e%2e/%2e%2e/jobs/1", [])).toBeNull();
  });
});
