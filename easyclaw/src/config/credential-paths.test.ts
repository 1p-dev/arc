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

  /**
   * #553. A run scoped with OPENCLAW_HOME had one path it could not move: the
   * legacy credentials dir read `env.HOME` directly instead of going through
   * the shared resolver, so `security audit --fix` under a scratch home
   * chmodded credential files in the operator's real home.
   *
   * The two halves are asserted separately on purpose. Neither settles the
   * other: a layout can name only in-scope paths for MUTATION while still
   * resolving a READ outside the scope, and reading the wrong tree is a
   * different failure from writing to it.
   */
  describe("OPENCLAW_HOME scoping (#553)", () => {
    const scratch = path.resolve("/tmp/scratch-home");

    it("resolves the legacy credentials READ inside the scoped home", () => {
      const layout = resolveCredentialLayout({
        env: { OPENCLAW_HOME: scratch, HOME: "/home/real" },
      });

      expect(layout.legacyHomeCredentialsDir).toBe(
        path.join(scratch, ".openclaw", "credentials"),
      );
      expect(layout.legacyUserPromptCredentialsDir).toBe(
        path.join(scratch, ".openclaw", "credentials", "user-prompt"),
      );
    });

    it("names no MUTATION target outside the scoped home", () => {
      const layout = resolveCredentialLayout({
        env: { OPENCLAW_HOME: scratch, HOME: "/home/real" },
      });

      // allCredentialDirs is the list chmodCredentialsAndAgentState iterates
      // and mutates; every entry has to sit under the scope the caller set.
      for (const dir of layout.allCredentialDirs) {
        expect(dir.startsWith(scratch)).toBe(true);
      }
      expect(layout.allCredentialDirs.some((dir) => dir.startsWith("/home/real"))).toBe(
        false,
      );
    });

    /**
     * The explicit override is the seam callers use to point the layout
     * somewhere deliberate, so it has to outrank the environment. Added after
     * a mutation that dropped `params.legacyHomeDir` entirely survived the
     * suite: nothing was asserting the parameter did anything.
     */
    it("lets an explicit legacyHomeDir outrank both OPENCLAW_HOME and HOME", () => {
      const layout = resolveCredentialLayout({
        env: { OPENCLAW_HOME: scratch, HOME: "/home/real" },
        legacyHomeDir: "/explicit/root",
      });

      expect(layout.legacyHomeCredentialsDir).toBe(
        path.resolve("/explicit/root/.openclaw/credentials"),
      );
    });

    it("still resolves to the real home when nothing scopes the run", () => {
      const layout = resolveCredentialLayout({
        env: { HOME: "/home/real" },
      });

      expect(layout.legacyHomeCredentialsDir).toBe(
        path.resolve("/home/real/.openclaw/credentials"),
      );
    });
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
