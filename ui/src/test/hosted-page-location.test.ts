import { describe, expect, it } from "vitest";
import { HOSTED_PAGE_LOCATION_CHANNEL, hostedPageLocationOf, hostedSiteOf } from "@/lib/hosted-page-location";

// A hosted page says where it is; the page wrote the message, so a page tab keeps only a path inside
// the site it opened, as a browser would settle it.
const SITE = "/__files__/0f1e2d3c4b5a69788796a5b4c3d2e1f0/";
const said = (location: unknown, channel: unknown = HOSTED_PAGE_LOCATION_CHANNEL) => hostedPageLocationOf({ channel, location }, SITE);

describe("where a hosted page says it is", () => {
  it("keeps a page, its query and its fragment inside the site", () => {
    expect(said(`${SITE}about.html?tab=2#team`)).toBe(`${SITE}about.html?tab=2#team`);
    expect(said(SITE)).toBe(SITE);
  });

  it("settles dot segments and keeps only what stays inside the site", () => {
    expect(said(`${SITE}blog/../about.html`)).toBe(`${SITE}about.html`);
    expect(said(`${SITE}../other/x.html`)).toBeNull();
    expect(said(`${SITE}%2e%2e/%2e%2e/api/x`)).toBeNull();
    expect(said("/__files__/0f1e2d3c4b5a69788796a5b4c3d2e1f0x/")).toBeNull();
  });

  it("refuses a step out of the site that only shows once the path is decoded", () => {
    for (const path of ["..%2f..%2fnotes/private.html", "blog/..%2F..%2f..%2fx.html", "..%5c..%5cx.html", "a%00.html", "%2e%2e%2fx.html", "%zz"]) {
      expect(said(`${SITE}${path}`), path).toBeNull();
    }
    expect(said(`${SITE}my%20page.html?next=..%2fx`)).toBe(`${SITE}my%20page.html?next=..%2fx`);
  });

  it("refuses another host, a protocol-relative or backslashed path, control characters and the oversized", () => {
    for (const location of [
      `https://elsewhere.test${SITE}`,
      `//elsewhere.test${SITE}`,
      `${SITE}\\..\\x`,
      `${SITE}a\nb`,
      `${SITE}a\u0000`,
      `javascript:alert(1)`,
      `${SITE}${"a".repeat(2100)}`,
      "",
    ]) {
      expect(said(location), JSON.stringify(location)).toBeNull();
    }
  });

  it("hears only its own channel, and only a string", () => {
    expect(said(SITE, "something-else")).toBeNull();
    expect(said(42)).toBeNull();
    expect(hostedPageLocationOf(null, SITE)).toBeNull();
    expect(hostedPageLocationOf("player-one:hosted-page-location", SITE)).toBeNull();
  });

  it("finds the site of a hosted page tab and nothing else", () => {
    expect(hostedSiteOf(`${SITE}about.html`)).toBe(SITE);
    expect(hostedSiteOf("/__files__/abc")).toBeNull();
    expect(hostedSiteOf("/jobs/1")).toBeNull();
    expect(hostedSiteOf(null)).toBeNull();
  });
});
