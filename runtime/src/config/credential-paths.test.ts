import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCredentialLayout } from "./credential-paths.js";

/**
 * Which directory the config home is under a given HOME is the canon ladder's
 * answer, not this module's: an existing `.openclaw` wins and is never moved,
 * and a home with nothing in it is born on `.easy` (03652c89d, "feat(canon):
 * [BEHAVIOUR] fresh installs are born on the Easy names").
 *
 * Before that flip every home answered `.openclaw`, so these fixtures could
 * name homes that do not exist -- `/home/node`, `/srv/easy`, `/explicit/root`
 * -- and still read as the historical tree. The answer now depends on what is
 * on disk, so every case builds a real home and says which install shape it is.
 * The state dir stays an unrelated absolute path where the case is about the
 * split: nothing resolves it against the filesystem.
 */
const tempRoots: string[] = [];

/** A home that has never been an Easy install: the ladder's fresh end. */
function freshHome(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "credential-paths-"));
  tempRoots.push(root);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  return home;
}

/** A home carrying the historical tree, which the ladder keeps on `.openclaw`. */
function legacyHome(): string {
  const home = freshHome();
  fs.mkdirSync(path.join(home, ".openclaw"), { recursive: true });
  return home;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("resolveCredentialLayout", () => {
  it("describes split managed state and legacy HOME roots", () => {
    const home = legacyHome();
    const layout = resolveCredentialLayout({
      env: { HOME: home, EASY_STATE_DIR: "/data/state" },
    });

    expect(layout).toEqual({
      stateCredentialsDir: path.resolve("/data/state/credentials"),
      oauthDir: path.resolve("/data/state/credentials"),
      legacyHomeCredentialsDir: path.join(home, ".openclaw", "credentials"),
      legacyUserPromptCredentialsDir: path.join(
        home,
        ".openclaw",
        "credentials",
        "user-prompt",
      ),
      allCredentialDirs: [
        path.resolve("/data/state/credentials"),
        path.join(home, ".openclaw", "credentials"),
      ],
    });
  });

  it("includes an explicit OAuth root without conflating it with state", () => {
    const home = legacyHome();
    const layout = resolveCredentialLayout({
      env: {
        HOME: home,
        EASY_STATE_DIR: "/data/state",
        OPENCLAW_OAUTH_DIR: "/mounted/oauth",
      },
    });

    expect(layout.allCredentialDirs).toEqual([
      path.resolve("/data/state/credentials"),
      path.resolve("/mounted/oauth"),
      path.join(home, ".openclaw", "credentials"),
    ]);
  });

  it("deduplicates roots when state already uses the historical HOME tree", () => {
    // The dedup this pins only happens when both roots resolve to one path, so
    // the historical tree has to be really there: with a home that does not
    // exist the ladder answers `.easy`, the two roots differ, and the case
    // passes for the wrong reason -- as an empty-result assertion would.
    const home = legacyHome();
    const layout = resolveCredentialLayout({
      env: { HOME: home },
      stateDir: path.join(home, ".openclaw"),
    });

    expect(layout.allCredentialDirs).toEqual([path.join(home, ".openclaw", "credentials")]);
  });

  /**
   * #553. A run scoped with EASY_HOME had one path it could not move: the
   * legacy credentials dir read `env.HOME` directly instead of going through
   * the shared resolver, so `security audit --fix` under a scratch home
   * chmodded credential files in the operator's real home.
   *
   * The two halves are asserted separately on purpose. Neither settles the
   * other: a layout can name only in-scope paths for MUTATION while still
   * resolving a READ outside the scope, and reading the wrong tree is a
   * different failure from writing to it.
   */
  describe("EASY_HOME scoping (#553)", () => {
    it("resolves the legacy credentials READ inside the scoped home", () => {
      const scratch = legacyHome();
      const layout = resolveCredentialLayout({
        env: { EASY_HOME: scratch, HOME: legacyHome() },
      });

      expect(layout.legacyHomeCredentialsDir).toBe(
        path.join(scratch, ".openclaw", "credentials"),
      );
      expect(layout.legacyUserPromptCredentialsDir).toBe(
        path.join(scratch, ".openclaw", "credentials", "user-prompt"),
      );
    });

    it("names no MUTATION target outside the scoped home", () => {
      const scratch = legacyHome();
      const real = legacyHome();
      const layout = resolveCredentialLayout({
        env: { EASY_HOME: scratch, HOME: real },
      });

      // allCredentialDirs is the list chmodCredentialsAndAgentState iterates
      // and mutates; every entry has to sit under the scope the caller set.
      for (const dir of layout.allCredentialDirs) {
        expect(dir.startsWith(scratch)).toBe(true);
      }
      expect(layout.allCredentialDirs.some((dir) => dir.startsWith(real))).toBe(false);
    });

    /**
     * The explicit override is the seam callers use to point the layout
     * somewhere deliberate, so it has to outrank the environment. Added after
     * a mutation that dropped `params.legacyHomeDir` entirely survived the
     * suite: nothing was asserting the parameter did anything.
     */
    it("lets an explicit legacyHomeDir outrank both EASY_HOME and HOME", () => {
      const explicit = legacyHome();
      const layout = resolveCredentialLayout({
        env: { EASY_HOME: legacyHome(), HOME: legacyHome() },
        legacyHomeDir: explicit,
      });

      expect(layout.legacyHomeCredentialsDir).toBe(
        path.join(explicit, ".openclaw", "credentials"),
      );
    });

    it("still resolves to the real home when nothing scopes the run", () => {
      const real = legacyHome();
      const layout = resolveCredentialLayout({
        env: { HOME: real },
      });

      expect(layout.legacyHomeCredentialsDir).toBe(path.join(real, ".openclaw", "credentials"));
    });
  });

  /**
   * The other end of the ladder, and the control that no name is hard-coded
   * here: every case above seeds `.openclaw` and gets it back, this one seeds
   * nothing and gets `.easy`. A resolver that stopped consulting the
   * filesystem fails one side of the pair whichever name it froze on.
   */
  it("puts the legacy credentials root on the Easy name under a fresh home", () => {
    const home = freshHome();
    const layout = resolveCredentialLayout({ env: { HOME: home } });

    expect(layout.legacyHomeCredentialsDir).toBe(path.join(home, ".easy", "credentials"));
  });

  it("does not treat an empty HOME value as the working directory", () => {
    const layout = resolveCredentialLayout({
      env: { HOME: "", EASY_STATE_DIR: "/srv/easy/state" },
    });

    // The claim is about the ROOT the layout falls back to, not the config-home
    // directory under it: this case cannot seed the OS home, so pinning the
    // spelling would make it read whichever home the worker happens to have.
    expect(layout.legacyHomeCredentialsDir.startsWith(`${path.resolve(os.homedir())}${path.sep}`)).toBe(
      true,
    );
    expect(layout.legacyHomeCredentialsDir.startsWith(path.resolve(process.cwd()))).toBe(false);
  });
});
