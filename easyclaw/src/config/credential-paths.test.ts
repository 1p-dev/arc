import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCredentialLayout } from "./credential-paths.js";

describe("resolveCredentialLayout", () => {
  it("describes split managed state and legacy HOME roots", () => {
    const layout = resolveCredentialLayout({
      env: { HOME: "/home/node", OPENCLAW_STATE_DIR: "/data/state" },
    });

    expect(layout).toEqual({
      stateCredentialsDir: path.resolve("/data/state/credentials"),
      oauthDir: path.resolve("/data/state/credentials"),
      legacyHomeCredentialsDir: path.resolve("/home/node/.openclaw/credentials"),
      legacyUserPromptCredentialsDir: path.resolve(
        "/home/node/.openclaw/credentials/user-prompt",
      ),
      allCredentialDirs: [
        path.resolve("/data/state/credentials"),
        path.resolve("/home/node/.openclaw/credentials"),
      ],
    });
  });

  it("includes an explicit OAuth root without conflating it with state", () => {
    const layout = resolveCredentialLayout({
      env: {
        HOME: "/home/node",
        OPENCLAW_STATE_DIR: "/data/state",
        OPENCLAW_OAUTH_DIR: "/mounted/oauth",
      },
    });

    expect(layout.allCredentialDirs).toEqual([
      path.resolve("/data/state/credentials"),
      path.resolve("/mounted/oauth"),
      path.resolve("/home/node/.openclaw/credentials"),
    ]);
  });

  it("deduplicates roots when state already uses the historical HOME tree", () => {
    const layout = resolveCredentialLayout({
      env: { HOME: "/srv/easy" },
      stateDir: "/srv/easy/.openclaw",
    });

    expect(layout.allCredentialDirs).toEqual([
      path.resolve("/srv/easy/.openclaw/credentials"),
    ]);
  });

  it("does not treat an empty HOME value as the working directory", () => {
    const layout = resolveCredentialLayout({
      env: { HOME: "", OPENCLAW_STATE_DIR: "/srv/easy/state" },
    });

    expect(layout.legacyHomeCredentialsDir).toBe(
      path.join(os.homedir(), ".openclaw", "credentials"),
    );
  });
});
