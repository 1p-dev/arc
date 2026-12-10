/**
 * The Google Cloud steps the Connections page and the agent show for one set
 * of choices. They must follow Google's Personal-mode quick setup (never
 * External, with no personal-Gmail dead end or app-password sending advice),
 * give the instance's own callback to paste, and link to enable exactly the
 * chosen services.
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
    expect(key?.body).toContain(
      "paste the address below. Tick Use this client for an AI-powered agent, since Arc is one; it grants nothing extra. Accept the terms of service and click Continue.",
    );
    expect(key?.body).toContain("Download JSON");
  });

  it("tells someone reusing their own Personal mode key to add the address, save, then add a secret, since Google never shows an old one again", () => {
    const tip = guideFor(["gmail"]).find((step) => step.copy)?.tip ?? "";
    expect(tip).toContain("Personal mode key for this account");
    expect(tip).toContain("click Save");
    expect(tip).toContain("Add secret");
    expect(tip.indexOf("click Save")).toBeLessThan(tip.indexOf("Add secret"));
  });

  it("follows Google's Personal-mode quick setup with no Internal-only instruction or personal-Gmail dead end", () => {
    const steps = guideFor(["gmail", "calendar"]);
    const personal = steps[0];
    const keyIndex = steps.findIndex((step) => step.copy);
    const apisIndex = steps.findIndex((step) => step.title.startsWith("Turn on"));

    expect(personal?.title).toContain("Personal mode");
    expect(personal?.links).toEqual([
      { label: "Open Personal mode setup", url: "https://console.cloud.google.com/auth/overview/personal" },
    ]);
    expect(personal?.body).toContain("Only the Google account that creates the app can authorise it");
    expect(personal?.tip).toContain("company Google account");
    expect(personal?.tip).toContain("admin may still have to allow");

    expect(keyIndex).toBeGreaterThan(0);
    expect(apisIndex).toBeGreaterThan(keyIndex);

    const allText = steps
      .flatMap((step) => [step.title, step.body ?? "", step.tip ?? "", ...(step.links ?? []).map((l) => l.label)])
      .join("\n");
    expect(allText).not.toContain("choose Internal");
    expect(allText).not.toContain("External");
    expect(allText).not.toContain("cannot connect");
    expect(allText).not.toContain("app password");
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
    expect(refused.find((step) => step.copy)?.tip).toContain("Google will refuse this address");
    expect(guideFor(["gmail"]).find((step) => step.copy)?.tip).not.toContain("Google will refuse");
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
