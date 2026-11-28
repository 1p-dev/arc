/**
 * The Google Cloud steps the Connections page and the agent show for one set
 * of choices. They must give an enable link for exactly the chosen services,
 * the instance's own callback to paste, and Internal, never External.
 */
import { describe, expect, it } from "vitest";
import { getGoogleWorkspaceConnectionRequirements } from "./google-workspace-config.js";
import { googleTakesRedirect, googleWorkspaceSetupGuide } from "./google-workspace-guide.js";

const CALLBACK = "https://player-one.example.com/oauth/google-workspace/callback";

function guideFor(services: string[]) {
  return googleWorkspaceSetupGuide(
    getGoogleWorkspaceConnectionRequirements({ services, access: "readwrite" }, { callbackUrl: CALLBACK }),
  );
}

describe("Google Workspace setup guide", () => {
  it("links each chosen API's enable page, and no other", () => {
    const apis = guideFor(["gmail", "calendar"]).find((step) => step.title.startsWith("Turn on"));
    expect(apis?.links).toEqual([
      {
        label: "Enable Calendar",
        url: "https://console.cloud.google.com/apis/enableflow;apiid=calendar-json.googleapis.com",
      },
      { label: "Enable Gmail", url: "https://console.cloud.google.com/apis/enableflow;apiid=gmail.googleapis.com" },
    ]);
  });

  it("gives the instance's own callback to paste as the redirect address", () => {
    const key = guideFor(["drive"]).find((step) => step.copy);
    expect(key?.copy).toEqual({ label: "Redirect address", value: CALLBACK });
    expect(key?.body).toContain("not Authorized JavaScript origins");
  });

  it("tells someone reusing a key to add the address, save, then add a secret, since Google never shows an old one again", () => {
    const tip = guideFor(["gmail"]).at(-1)?.tip ?? "";
    expect(tip).toContain("click Save");
    expect(tip).toContain("Add secret");
    expect(tip.indexOf("click Save")).toBeLessThan(tip.indexOf("Add secret"));
  });

  it("asks for an Internal app and says what a personal Gmail account can do instead", () => {
    const screen = guideFor(["gmail"]).find((step) => step.title === "Set up the sign-in screen");
    expect(screen?.body).toContain("choose Internal");
    expect(screen?.body).not.toContain("External");
    expect(screen?.tip).toContain("app password");
  });

  it("links YouTube to the YouTube Data API v3 enable page", () => {
    const apis = guideFor(["youtube"]).find((step) => step.title.startsWith("Turn on"));
    expect(apis?.links).toEqual([
      { label: "Enable YouTube", url: "https://console.cloud.google.com/apis/enableflow;apiid=youtube.googleapis.com" },
    ]);
  });

  it("links only to Google Cloud over https", () => {
    for (const step of guideFor([
      "admin",
      "docs",
      "drive",
      "gmail",
      "sheets",
      "slides",
      "tasks",
      "calendar",
      "youtube",
    ])) {
      for (const link of step.links ?? []) {
        expect(link.url.startsWith("https://console.cloud.google.com/")).toBe(true);
      }
    }
  });

  it("says when Google will refuse the instance's own redirect address, and what it takes", () => {
    for (const url of [
      "https://1p.localhost/oauth/google-workspace/callback",
      "https://nas.lan/oauth/google-workspace/callback",
      "https://player.internal/oauth/google-workspace/callback",
      "https://192.168.0.10/oauth/google-workspace/callback",
      "https://intranet/oauth/google-workspace/callback",
    ]) {
      expect(googleTakesRedirect(url), url).toBe(false);
    }
    for (const url of [
      "https://localhost/oauth/google-workspace/callback",
      "https://127.0.0.1/oauth/google-workspace/callback",
      "https://tenant.1p.dev/oauth/google-workspace/callback",
      "https://player.example.co.uk/oauth/google-workspace/callback",
    ]) {
      expect(googleTakesRedirect(url), url).toBe(true);
    }
    const refused = googleWorkspaceSetupGuide(
      getGoogleWorkspaceConnectionRequirements(
        { services: ["gmail"], access: "readwrite" },
        { callbackUrl: "https://1p.localhost/oauth/google-workspace/callback" },
      ),
    );
    expect(refused.at(-1)?.tip).toContain("Google will refuse this address");
    expect(guideFor(["gmail"]).at(-1)?.tip).not.toContain("Google will refuse");
  });

  it("refuses a plain http redirect address unless it is localhost, as Google does", () => {
    for (const url of [
      "http://player.example.com/oauth/google-workspace/callback",
      "http://tenant.1p.dev/oauth/google-workspace/callback",
      "ftp://player.example.com/oauth/google-workspace/callback",
    ]) {
      expect(googleTakesRedirect(url), url).toBe(false);
    }
    for (const url of [
      "http://localhost:18789/oauth/google-workspace/callback",
      "http://127.0.0.1:18789/oauth/google-workspace/callback",
      "http://[::1]:18789/oauth/google-workspace/callback",
    ]) {
      expect(googleTakesRedirect(url), url).toBe(true);
    }
  });
});
