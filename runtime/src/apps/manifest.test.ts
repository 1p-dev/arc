import { describe, expect, it } from "vitest";
import { ICONS } from "../canon/a2ui-chat-catalogue.mjs";
import { parseAppManifest, parseAppManifestText } from "./manifest.js";

const good = {
  name: "pulse",
  title: "Pulse",
  description: "What the arc is doing now.",
  places: ["page", "tile"],
};

function problems(raw: unknown, folder = "pulse"): string[] {
  const parsed = parseAppManifest(raw, folder);
  return parsed.ok ? [] : parsed.problems;
}

describe("app.json manifest", () => {
  it("reads a good manifest", () => {
    expect(parseAppManifest(good, "pulse")).toEqual({ ok: true, manifest: good });
    expect(parseAppManifest({ ...good, version: "1.2.0", icon: ICONS[0] }, "pulse").ok).toBe(true);
  });

  it("refuses an unknown key with the nearest field as a hint, so a typo never passes silently", () => {
    const found = problems({ ...good, place: ["page"] });
    expect(found.join("\n")).toContain('/place: is not a manifest field (did you mean "places"?)');
  });

  it("refuses a name that differs from its folder, or is not a slug", () => {
    expect(problems(good, "other").join("\n")).toContain('must equal its folder\'s name "other"');
    for (const name of ["Pulse", "../pulse", "pulse/x", "-pulse", "p".repeat(41), "pulsé"]) {
      expect(problems({ ...good, name }, name).join("\n")).toContain("/name:");
    }
  });

  it("refuses an empty, unknown or repeated place", () => {
    expect(problems({ ...good, places: [] }).join("\n")).toContain("/places:");
    expect(problems({ ...good, places: ["sidebar"] }).join("\n")).toContain('"sidebar" is not one of');
    expect(problems({ ...good, places: ["page", "page"] }).join("\n")).toContain("listed twice");
  });

  it("takes a Window as a place: the app on its own URL in a separate browser window", () => {
    expect(parseAppManifest({ ...good, places: ["window"] }, "pulse").ok).toBe(true);
    expect(parseAppManifest({ ...good, places: ["page", "panel", "tile", "window"] }, "pulse").ok).toBe(true);
  });

  it("has no methods field: an app reaches the gateway as the person, and an old manifest is told to drop it", () => {
    for (const methods of [[], ["journal.query"], "x"]) {
      expect(problems({ ...good, methods })).toEqual([
        "/methods: is no longer a manifest field: an app reaches every method the person who opens it can, through its own credential; remove this field",
      ]);
    }
  });

  it("takes an icon only by a catalogue icon name, never a path", () => {
    expect(problems({ ...good, icon: "../../etc/passwd" }).join("\n")).toContain("/icon:");
    expect(problems({ ...good, icon: "icon.png" }).join("\n")).toContain("/icon:");
  });

  it("refuses long or multi-line text, and reports a missing field once", () => {
    expect(problems({ ...good, title: "t".repeat(81) }).join("\n")).toContain("/title:");
    expect(problems({ ...good, description: "one\ntwo" }).join("\n")).toContain("/description:");
    const { title: _title, ...noTitle } = good;
    expect(problems(noTitle).filter((line) => line.startsWith("/title:"))).toEqual(["/title: is required"]);
  });

  it("answers bad JSON and a non-object as problems, not exceptions", () => {
    expect(parseAppManifestText("{", "pulse")).toEqual({ ok: false, problems: ["/: app.json is not valid JSON"] });
    expect(parseAppManifest([good], "pulse").ok).toBe(false);
  });
});
