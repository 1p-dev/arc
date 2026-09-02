import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalMediaAccessError, assertLocalMediaAllowed } from "./local-media-access.js";

/**
 * The guard that decides whether a local file may be read as media.
 *
 * The module had no direct suite. It has one now because of the state-directory
 * re-home: the cross-agent rule compares a resolver-derived state directory
 * against a REALPATHED candidate, so on any install whose state directory is
 * reached through a compatibility symlink (`~/.openclaw -> .easy`) the two are
 * spelled differently and the rule is silently never applied.
 */

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

type StateFixture = {
  /** The directory the state really lives in. */
  realStateDir: string;
  /** The same directory spelled through a compatibility symlink. */
  linkedStateDir: string;
  /** `<state>/workspace-agentb/secret.png`, another agent's tree. */
  crossAgentFile: (stateDir: string) => string;
  /** `<state>/workspace/own.png`, the default agent's own tree. */
  ownFile: (stateDir: string) => string;
};

function createStateFixture(options: { rootResolvingToStateDir?: boolean } = {}): StateFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "easy-local-media-access-"));
  temporaryDirectories.push(root);
  const realStateDir = path.join(root, ".easy");
  for (const name of ["workspace", "workspace-agentb", "sandboxes"]) {
    fs.mkdirSync(path.join(realStateDir, name), { recursive: true });
  }
  fs.writeFileSync(path.join(realStateDir, "workspace-agentb", "secret.png"), "b");
  fs.writeFileSync(path.join(realStateDir, "workspace", "own.png"), "a");
  if (options.rootResolvingToStateDir) {
    // One of the four default roots resolving to the state directory is what
    // makes the cross-agent rule DECIDE rather than merely agree with the
    // fallback: without it, `workspace-<agent>` is outside every root and the
    // generic "not under an allowed directory" refusal masks the rule's
    // silence. `<state>/media` is the root chosen because the guard does not
    // treat it specially -- only the one named `workspace` is load-bearing.
    fs.symlinkSync(realStateDir, path.join(realStateDir, "media"));
  } else {
    fs.mkdirSync(path.join(realStateDir, "media"), { recursive: true });
  }
  // Relative, exactly as the compatibility link on a re-homed install is written.
  fs.symlinkSync(".easy", path.join(root, ".openclaw"));
  return {
    realStateDir,
    linkedStateDir: path.join(root, ".openclaw"),
    crossAgentFile: (stateDir) => path.join(stateDir, "workspace-agentb", "secret.png"),
    ownFile: (stateDir) => path.join(stateDir, "workspace", "own.png"),
  };
}

async function refusal(promise: Promise<void>): Promise<LocalMediaAccessError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LocalMediaAccessError) return error;
    throw error;
  }
  throw new Error("expected a LocalMediaAccessError, the call resolved");
}

const runOnPosix = it.runIf(process.platform !== "win32");

describe("cross-agent workspace refusal through a symlinked state directory", () => {
  runOnPosix("refuses another agent's workspace when the state dir is symlinked", async () => {
    const fixture = createStateFixture({ rootResolvingToStateDir: true });
    vi.stubEnv("EASY_STATE_DIR", fixture.linkedStateDir);

    const error = await refusal(
      assertLocalMediaAllowed(fixture.crossAgentFile(fixture.linkedStateDir), undefined),
    );

    expect(error.code).toBe("path-not-allowed");
  });

  runOnPosix("refuses the same tree spelled with the real state dir (control)", async () => {
    // Green on both sides of the fix: nothing is symlinked in the comparison, so
    // the rule was already comparing like with like.
    const fixture = createStateFixture({ rootResolvingToStateDir: true });
    vi.stubEnv("EASY_STATE_DIR", fixture.realStateDir);

    const error = await refusal(
      assertLocalMediaAllowed(fixture.crossAgentFile(fixture.realStateDir), undefined),
    );

    expect(error.code).toBe("path-not-allowed");
  });

  runOnPosix("still allows the agent's own workspace through the symlink", async () => {
    // The control that the refusals above are the rule biting rather than the
    // fixture being unreadable: the same spelling, an allowed tree, allowed.
    const fixture = createStateFixture({ rootResolvingToStateDir: true });
    vi.stubEnv("EASY_STATE_DIR", fixture.linkedStateDir);

    await expect(
      assertLocalMediaAllowed(fixture.ownFile(fixture.linkedStateDir), undefined),
    ).resolves.toBeUndefined();
  });

  runOnPosix("refuses a sibling workspace with the roots in their ordinary shape", async () => {
    // Green on both sides. With no root resolving above the state directory the
    // fallback refuses too, which is why the quiet rule is a latent exposure
    // rather than a live one: it is one added root away from an open door.
    const fixture = createStateFixture();
    vi.stubEnv("EASY_STATE_DIR", fixture.linkedStateDir);

    const error = await refusal(
      assertLocalMediaAllowed(fixture.crossAgentFile(fixture.linkedStateDir), undefined),
    );

    expect(error.code).toBe("path-not-allowed");
  });

  runOnPosix("refuses a sibling workspace that does not exist yet", async () => {
    // A missing file has no realpath, so the candidate stays lexical; the rule
    // must still refuse it.
    const fixture = createStateFixture({ rootResolvingToStateDir: true });
    vi.stubEnv("EASY_STATE_DIR", fixture.linkedStateDir);

    const error = await refusal(
      assertLocalMediaAllowed(
        path.join(fixture.linkedStateDir, "workspace-agentb", "not-there.png"),
        undefined,
      ),
    );

    expect(error.code).toBe("path-not-allowed");
  });
});

describe("local media roots", () => {
  runOnPosix("allows a file under an explicitly passed root", async () => {
    const fixture = createStateFixture();

    await expect(
      assertLocalMediaAllowed(fixture.ownFile(fixture.linkedStateDir), [
        path.join(fixture.linkedStateDir, "workspace"),
      ]),
    ).resolves.toBeUndefined();
  });

  runOnPosix("allows an explicitly passed sibling workspace", async () => {
    // Explicit roots are the agent-scoped list, which deliberately carries the
    // caller's OWN `workspace-<agent>` tree: the cross-agent rule is skipped by
    // design when the caller names its roots.
    const fixture = createStateFixture();

    await expect(
      assertLocalMediaAllowed(fixture.crossAgentFile(fixture.linkedStateDir), [
        path.join(fixture.linkedStateDir, "workspace-agentb"),
      ]),
    ).resolves.toBeUndefined();
  });

  runOnPosix("refuses a file outside every passed root", async () => {
    const fixture = createStateFixture();

    const error = await refusal(
      assertLocalMediaAllowed(fixture.crossAgentFile(fixture.linkedStateDir), [
        path.join(fixture.linkedStateDir, "workspace"),
      ]),
    );

    expect(error.code).toBe("path-not-allowed");
  });

  runOnPosix("refuses the filesystem root as a root", async () => {
    const fixture = createStateFixture();

    const error = await refusal(
      assertLocalMediaAllowed(fixture.ownFile(fixture.linkedStateDir), [path.parse(os.tmpdir()).root]),
    );

    expect(error.code).toBe("invalid-root");
  });

  it("skips every check when the caller asks for any root", async () => {
    await expect(assertLocalMediaAllowed("//server/share/x.png", "any")).resolves.toBeUndefined();
  });

  it("refuses a Windows network path", async () => {
    // `isWindowsNetworkPath` is win32-only by design: on POSIX a backslash is a
    // filename character, so the same string must fall through to the ordinary
    // root check rather than be refused as a UNC path.
    const error = await refusal(assertLocalMediaAllowed("\\\\server\\share\\x.png", []));

    expect(error.code).toBe(
      process.platform === "win32" ? "network-path-not-allowed" : "path-not-allowed",
    );
  });
});
