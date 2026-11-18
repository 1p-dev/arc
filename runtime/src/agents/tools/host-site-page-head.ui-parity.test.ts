// The channel a framed hosted page posts its location on has two copies with no
// import path between them: the runtime's, in the line it puts in every page it
// serves (host-site-page-head.ts), and the UI's, which a page tab listens on
// (ui/src/lib/hosted-page-location.ts). If they disagree, the agent is no longer
// told where the person moved in a hosted site, and nothing else fails. The UI
// module is loaded by a computed path so the runtime's type-check never follows
// it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { HOSTED_PAGE_LOCATION_CHANNEL } from "./host-site-page-head.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "..", "ui", "src", "lib", "hosted-page-location.ts");

type UiModule = {
  HOSTED_PAGE_LOCATION_CHANNEL: string;
  hostedPageLocationOf: (data: unknown, site: string) => string | null;
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

describe("the hosted page's location channel and the UI's copy agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(typeof ui.hostedPageLocationOf).toBe("function");
  });

  it("names the same channel, so the page tab hears what the served page says", () => {
    expect(ui.HOSTED_PAGE_LOCATION_CHANNEL).toBe(HOSTED_PAGE_LOCATION_CHANNEL);
    const site = "/__files__/abc/";
    expect(ui.hostedPageLocationOf({ channel: HOSTED_PAGE_LOCATION_CHANNEL, location: `${site}x.html` }, site)).toBe(
      `${site}x.html`,
    );
  });
});
