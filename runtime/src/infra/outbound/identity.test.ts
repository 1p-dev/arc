import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveAgentIdentityMock = vi.hoisted(() => vi.fn());
const resolveOwnAgentNameMock = vi.hoisted(() => vi.fn((): string | undefined => undefined));
const resolveAgentEmojiMock = vi.hoisted(() => vi.fn((): string | undefined => undefined));
const resolveAgentAvatarMock = vi.hoisted(() => vi.fn((): unknown => ({ kind: "none", reason: "no_card" })));

vi.mock("../../agents/identity.js", () => ({
  resolveAgentIdentity: (...args: unknown[]) => resolveAgentIdentityMock(...args),
}));

// The name, emoji and picture are the agent's contact card's.
vi.mock("../../agents/agent-name.js", () => ({
  resolveOwnAgentName: (...args: unknown[]) => resolveOwnAgentNameMock(...(args as [])),
}));
vi.mock("../../agents/agent-emoji.js", () => ({
  resolveAgentEmoji: (...args: unknown[]) => resolveAgentEmojiMock(...(args as [])),
}));
vi.mock("../../agents/identity-avatar.js", () => ({
  resolveAgentAvatar: (...args: unknown[]) => resolveAgentAvatarMock(...(args as [])),
}));

type IdentityModule = typeof import("./identity.js");

let normalizeOutboundIdentity: IdentityModule["normalizeOutboundIdentity"];
let resolveAgentOutboundIdentity: IdentityModule["resolveAgentOutboundIdentity"];

beforeEach(async () => {
  vi.resetModules();
  ({ normalizeOutboundIdentity, resolveAgentOutboundIdentity } = await import("./identity.js"));
});

describe("normalizeOutboundIdentity", () => {
  it("trims fields and drops empty identities", () => {
    expect(
      normalizeOutboundIdentity({
        name: "  Demo Bot  ",
        avatarUrl: " https://example.com/a.png ",
        emoji: "  🤖  ",
        theme: "  ocean  ",
      }),
    ).toEqual({
      name: "Demo Bot",
      avatarUrl: "https://example.com/a.png",
      emoji: "🤖",
      theme: "ocean",
    });
    expect(
      normalizeOutboundIdentity({
        name: "  ",
        avatarUrl: "\n",
        emoji: "",
      }),
    ).toBeUndefined();
  });
});

describe("resolveAgentOutboundIdentity", () => {
  it("builds normalized identity data from the card's name and emoji and the registration's theme", () => {
    resolveOwnAgentNameMock.mockReturnValueOnce("  Agent Smith  ");
    resolveAgentEmojiMock.mockReturnValueOnce("🕶️");
    resolveAgentIdentityMock.mockReturnValueOnce({ theme: "  noir  " });

    expect(resolveAgentOutboundIdentity({} as never, "main")).toEqual({
      name: "Agent Smith",
      emoji: "🕶️",
      theme: "noir",
    });
  });

  it("is nothing for an agent with no name, emoji, theme or picture", () => {
    resolveOwnAgentNameMock.mockReturnValueOnce("   ");
    resolveAgentIdentityMock.mockReturnValueOnce({});

    expect(resolveAgentOutboundIdentity({} as never, "main")).toBeUndefined();
  });
});

// #904: Slack showed Mai's name but not her face. Slack fetches `icon_url`
// itself, so a local avatar is offered through the instance's public avatar
// route on its public address, never a path behind sign-in.
describe("an agent's own avatar as a public URL", () => {
  let avatarFile = "";

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbound-identity-"));
    avatarFile = path.join(dir, "contact-0123.png");
    fs.writeFileSync(avatarFile, "face");
    resolveAgentIdentityMock.mockReturnValue({});
    resolveOwnAgentNameMock.mockReturnValue("Mai");
    const stat = fs.statSync(avatarFile);
    resolveAgentAvatarMock.mockReturnValue({
      kind: "local",
      filePath: avatarFile,
      file: { filePath: avatarFile, contentType: "image/png", modifiedMs: stat.mtimeMs, size: stat.size },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(path.dirname(avatarFile), { recursive: true, force: true });
  });

  it("offers it on the public address, fingerprinted so a new face is a new URL", () => {
    vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "https://mai.example/");
    const version = Math.floor(fs.statSync(avatarFile).mtimeMs).toString(36);

    expect(resolveAgentOutboundIdentity({} as never, "main")).toEqual({
      name: "Mai",
      avatarUrl: `https://mai.example/__avatars__/main?v=${version}`,
    });
  });

  it("offers none without an https public address, or without an avatar file", () => {
    vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "");
    expect(resolveAgentOutboundIdentity({} as never, "main")).toEqual({ name: "Mai" });

    vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "http://mai.example");
    expect(resolveAgentOutboundIdentity({} as never, "main")).toEqual({ name: "Mai" });

    vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "https://mai.example");
    resolveAgentAvatarMock.mockReturnValue({ kind: "none", reason: "no_picture" });
    expect(resolveAgentOutboundIdentity({} as never, "main")).toEqual({ name: "Mai" });
  });
});
