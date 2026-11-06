/**
 * A local read with no roots meets the agent file policy too (#92 review).
 *
 * Slack's and Mattermost's sends, the plugin actions and the auto-replies call
 * `loadWebMedia` with no roots, and that read went through the plain reader:
 * root containment against the default roots and nothing else, so a hard link
 * an agent made in a default root to the live config was sent. And an empty
 * roots list was turned into "the defaults" on the way, where it means nothing.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOutboundMediaLoadOptions } from "./load-options.js";
import { loadWebMedia } from "./web-media.js";

let root: string;
let stateDir: string;
let liveConfig: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "media-default-roots-")));
  stateDir = path.join(root, "state");
  liveConfig = path.join(stateDir, "1p.json");
  fs.mkdirSync(path.join(stateDir, "workspace"), { recursive: true });
  fs.writeFileSync(liveConfig, JSON.stringify({ gateway: { auth: { token: "the gateway token" } } }));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", liveConfig);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A file in `<stateDir>/workspace`, one of the default roots. */
function inDefaultRoot(name: string): string {
  return path.join(stateDir, "workspace", name);
}

describe("a local read with no roots", () => {
  it("reads an ordinary file in a default root", async () => {
    fs.writeFileSync(inDefaultRoot("note.txt"), "an ordinary note");
    const media = await loadWebMedia(inDefaultRoot("note.txt"), buildOutboundMediaLoadOptions({ maxBytes: 1024 }));
    expect(media.buffer.toString("utf8")).toBe("an ordinary note");
  });

  it("refuses a hard link in a default root to the live config", async () => {
    fs.linkSync(liveConfig, inDefaultRoot("cfg.json"));
    await expect(
      loadWebMedia(inDefaultRoot("cfg.json"), buildOutboundMediaLoadOptions({ maxBytes: 1024 })),
    ).rejects.toThrow(/hardlink/i);
  });
});

describe("a URL of a scheme the loader does not fetch (#92 review, second round)", () => {
  // It was read as a path relative to the gateway's working directory, where
  // `x://` and enough `../` reach any file under an allowed root.
  it.each(["x://", "ftp://", "mxc://"])("is refused for %s, not read as a path", async (scheme) => {
    fs.writeFileSync(inDefaultRoot("note.txt"), "an ordinary note");
    const climb = `${scheme}${"../".repeat(40)}${inDefaultRoot("note.txt").replace(/^\//, "")}`;
    await expect(loadWebMedia(climb, buildOutboundMediaLoadOptions({ maxBytes: 1024 }))).rejects.toThrow(
      /not a file path or a URL it fetches/,
    );
  });
});

describe("an empty roots list", () => {
  it("allows nothing, not the defaults", async () => {
    fs.writeFileSync(inDefaultRoot("note.txt"), "an ordinary note");
    await expect(
      loadWebMedia(inDefaultRoot("note.txt"), buildOutboundMediaLoadOptions({ maxBytes: 1024, mediaLocalRoots: [] })),
    ).rejects.toThrow(/not under an allowed directory/);
  });
});
