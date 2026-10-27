import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveAgentIdentityMock = vi.hoisted(() => vi.fn());
const resolveOwnAgentNameMock = vi.hoisted(() => vi.fn((): string | undefined => undefined));
const resolveAgentAvatarMock = vi.hoisted(() => vi.fn());
const resolveAgentAvatarFileMock = vi.hoisted(() => vi.fn((): string | null => null));

vi.mock("../../agents/identity.js", () => ({
  resolveAgentIdentity: (...args: unknown[]) => resolveAgentIdentityMock(...args),
}));

// The name is the agent's contact card's (`agents/agent-name.ts`).
vi.mock("../../agents/agent-name.js", () => ({
  resolveOwnAgentName: (...args: unknown[]) => resolveOwnAgentNameMock(...(args as [])),
}));

vi.mock("../../agents/identity-avatar.js", () => ({
  resolveAgentAvatar: (...args: unknown[]) => resolveAgentAvatarMock(...args),
  resolveAgentAvatarFile: (...args: unknown[]) => resolveAgentAvatarFileMock(...(args as [])),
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
  it("builds normalized identity data and keeps only remote avatars", () => {
    resolveOwnAgentNameMock.mockReturnValueOnce("  Agent Smith  ");
    resolveAgentIdentityMock.mockReturnValueOnce({
      emoji: "  🕶️  ",
      theme: "  noir  ",
    });
    resolveAgentAvatarMock.mockReturnValueOnce({
      kind: "remote",
      url: "https://example.com/avatar.png",
    });

    expect(resolveAgentOutboundIdentity({} as never, "main")).toEqual({
      name: "Agent Smith",
      emoji: "🕶️",
      avatarUrl: "https://example.com/avatar.png",
      theme: "noir",
    });
  });

  it("drops blank and non-remote avatar values after normalization", () => {
    resolveOwnAgentNameMock.mockReturnValueOnce("   ");
    resolveAgentIdentityMock.mockReturnValueOnce({
      emoji: "",
    });
    resolveAgentAvatarMock.mockReturnValueOnce({
      kind: "data",
      dataUrl: "data:image/png;base64,abc",
    });

    expect(resolveAgentOutboundIdentity({} as never, "main")).toBeUndefined();
  });

  it("drops blank remote avatar urls while keeping other identity fields", () => {
    resolveOwnAgentNameMock.mockReturnValueOnce("  Agent Smith  ");
    resolveAgentIdentityMock.mockReturnValueOnce({
      emoji: "  🕶️  ",
    });
    resolveAgentAvatarMock.mockReturnValueOnce({
      kind: "remote",
      url: "   ",
    });

    expect(resolveAgentOutboundIdentity({} as never, "main")).toEqual({
      name: "Agent Smith",
      emoji: "🕶️",
    });
  });
});

// #904: Slack showed Mai's name but not her face. Slack fetches `icon_url`
// itself, so a local avatar is offered through the instance's public avatar
// route on its public address, never a path behind sign-in.
describe("an agent's own avatar as a public URL", () => {
  let avatarFile = "";

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbound-identity-"));
    avatarFile = path.join(dir, "avatar.webp");
    fs.writeFileSync(avatarFile, "face");
    resolveAgentIdentityMock.mockReturnValue({});
    resolveOwnAgentNameMock.mockReturnValue("Mai");
    resolveAgentAvatarMock.mockReturnValue({ kind: "local", filePath: avatarFile });
    resolveAgentAvatarFileMock.mockReturnValue(avatarFile);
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
    resolveAgentAvatarFileMock.mockReturnValue(null);
    expect(resolveAgentOutboundIdentity({} as never, "main")).toEqual({ name: "Mai" });
  });
});
