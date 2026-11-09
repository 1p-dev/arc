/**
 * The Google Cloud steps the Connections page and the agent show for one set
 * of choices. They must give an enable link for exactly the chosen services,
 * the instance's own callback to paste, and Internal, never External.
 */
import { describe, expect, it } from "vitest";
import { getGoogleWorkspaceConnectionRequirements } from "./google-workspace-config.js";
import { googleWorkspaceSetupGuide } from "./google-workspace-guide.js";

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
    expect(key?.tip).toContain("not Authorized JavaScript origins");
  });

  it("asks for an Internal app and says what a personal Gmail account can do instead", () => {
    const screen = guideFor(["gmail"]).find((step) => step.title === "Set up the sign-in screen");
    expect(screen?.body).toContain("choose Internal");
    expect(screen?.body).not.toContain("External");
    expect(screen?.tip).toContain("app password");
  });

  it("links only to Google Cloud over https", () => {
    for (const step of guideFor(["admin", "docs", "drive", "gmail", "sheets", "slides", "tasks", "calendar"])) {
      for (const link of step.links ?? []) {
        expect(link.url.startsWith("https://console.cloud.google.com/")).toBe(true);
      }
    }
  });
});
