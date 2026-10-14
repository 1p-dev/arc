import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hardenApprovedExecutionPaths, revalidateApprovedCwdSnapshot } from "./invoke-system-run-plan.js";

/**
 * An ask-approved exec must survive a state directory reached through a
 * compatibility symlink.
 *
 * `~/.openclaw -> .1p` (the re-home shape the host step leaves so stored
 * absolute paths under an old state directory still resolve) puts a symlink
 * under a writable parent in EVERY workspace cwd spelled the old way. Judging
 * the REQUESTED spelling refused all of them; the
 * canonical chain is what the exec actually runs in, and it is what the
 * revalidation on the other side of the approval already re-examines.
 */

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

type ReHomeFixture = {
  /** The writable directory that holds both spellings. */
  home: string;
  /** `<home>/.1p/workspaces/w1`, the directory that really exists. */
  realWorkspace: string;
  /** `<home>/.openclaw/workspaces/w1`, the same directory through the symlink. */
  spelledWorkspace: string;
};

function createReHomeFixture(): ReHomeFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-symlinked-approval-cwd-"));
  temporaryDirectories.push(root);
  const home = path.join(root, "home");
  const realWorkspace = path.join(home, ".1p", "workspaces", "w1");
  fs.mkdirSync(realWorkspace, { recursive: true });
  // Relative, exactly as the compatibility link on a re-homed install is written.
  fs.symlinkSync(".1p", path.join(home, ".openclaw"));
  return {
    home,
    realWorkspace,
    spelledWorkspace: path.join(home, ".openclaw", "workspaces", "w1"),
  };
}

const runOnPosix = it.runIf(process.platform !== "win32");

describe("approved-exec cwd hardening through a symlinked state directory", () => {
  runOnPosix("accepts a workspace cwd spelled through the compatibility symlink", () => {
    const fixture = createReHomeFixture();
    // The symlink's parent is writable by this process, which is what
    // `hasMutableSymlinkPathComponentSync` calls mutable. Nothing about the cwd
    // is dishonest: it is the same directory, spelled through the link the
    // installer left behind.
    expect(fs.accessSync(fixture.home, fs.constants.W_OK)).toBeUndefined();
    expect(fs.lstatSync(path.join(fixture.home, ".openclaw")).isSymbolicLink()).toBe(true);

    const hardened = hardenApprovedExecutionPaths({
      approvedByAsk: true,
      argv: ["/bin/echo", "SAFE"],
      shellCommand: null,
      cwd: fixture.spelledWorkspace,
    });

    expect(hardened.ok).toBe(true);
    if (!hardened.ok) {
      throw new Error("unreachable");
    }
    // The hardened cwd is the canonical one, so the exec never depends on the link.
    expect(hardened.cwd).toBe(fs.realpathSync(fixture.spelledWorkspace));
    expect(hardened.cwd).toBe(fs.realpathSync(fixture.realWorkspace));
    // Pinned to the canonical executable, which is the hardening's other half
    // and unrelated to the cwd: /bin is itself a symlink on many distributions.
    expect(hardened.argv).toEqual([fs.realpathSync("/bin/echo"), "SAFE"]);
    expect(hardened.approvedCwdSnapshot?.cwd).toBe(fs.realpathSync(fixture.realWorkspace));
    // And the approval survives to execution time.
    expect(revalidateApprovedCwdSnapshot({ snapshot: hardened.approvedCwdSnapshot! })).toBe(true);
  });

  runOnPosix("refuses a mutable symlink component in the CANONICAL chain", () => {
    // The swap race the predicate exists for: realpath answers, and a component
    // of the answer is (or becomes) a symlink under a writable parent. Driven by
    // making realpathSync return that spelling, which is the only deterministic
    // way to place a symlink in a chain realpath has just resolved.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-canonical-chain-race-"));
    temporaryDirectories.push(root);
    const real = path.join(root, "real", "w");
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(path.join(root, "real"), path.join(root, "alias"));
    const viaAlias = path.join(root, "alias", "w");

    const realpathSync = fs.realpathSync.bind(fs);
    vi.spyOn(fs, "realpathSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) =>
      path.resolve(String(target)) === real
        ? viaAlias
        : realpathSync(target, ...(rest as []))) as typeof fs.realpathSync);

    const hardened = hardenApprovedExecutionPaths({
      approvedByAsk: true,
      argv: ["/bin/echo", "SAFE"],
      shellCommand: null,
      cwd: real,
    });

    expect(hardened.ok).toBe(false);
    if (hardened.ok) {
      throw new Error("unreachable");
    }
    expect(hardened.message).toBe("SYSTEM_RUN_DENIED: approval requires canonical cwd (no symlink path components)");
  });

  runOnPosix("still refuses a cwd whose own final component is a symlink", () => {
    const fixture = createReHomeFixture();
    const link = path.join(fixture.home, "w1-link");
    fs.symlinkSync(fixture.realWorkspace, link);

    const hardened = hardenApprovedExecutionPaths({
      approvedByAsk: true,
      argv: ["/bin/echo", "SAFE"],
      shellCommand: null,
      cwd: link,
    });

    expect(hardened.ok).toBe(false);
    if (hardened.ok) {
      throw new Error("unreachable");
    }
    expect(hardened.message).toBe("SYSTEM_RUN_DENIED: approval requires canonical cwd (no symlink cwd)");
  });

  runOnPosix("still refuses a cwd that does not exist", () => {
    const fixture = createReHomeFixture();

    const hardened = hardenApprovedExecutionPaths({
      approvedByAsk: true,
      argv: ["/bin/echo", "SAFE"],
      shellCommand: null,
      cwd: path.join(fixture.spelledWorkspace, "gone"),
    });

    expect(hardened.ok).toBe(false);
    if (hardened.ok) {
      throw new Error("unreachable");
    }
    expect(hardened.message).toBe("SYSTEM_RUN_DENIED: approval requires an existing canonical cwd");
  });

  runOnPosix("leaves an unsymlinked cwd exactly as it was", () => {
    const fixture = createReHomeFixture();

    const hardened = hardenApprovedExecutionPaths({
      approvedByAsk: true,
      argv: ["/bin/echo", "SAFE"],
      shellCommand: null,
      cwd: fixture.realWorkspace,
    });

    expect(hardened.ok).toBe(true);
    if (!hardened.ok) {
      throw new Error("unreachable");
    }
    expect(hardened.cwd).toBe(fs.realpathSync(fixture.realWorkspace));
  });

  runOnPosix("does not touch a cwd that was not approved by ask", () => {
    const fixture = createReHomeFixture();

    const hardened = hardenApprovedExecutionPaths({
      approvedByAsk: false,
      argv: ["/bin/echo", "SAFE"],
      shellCommand: null,
      cwd: fixture.spelledWorkspace,
    });

    expect(hardened.ok).toBe(true);
    if (!hardened.ok) {
      throw new Error("unreachable");
    }
    expect(hardened.cwd).toBe(fixture.spelledWorkspace);
    expect(hardened.approvedCwdSnapshot).toBeUndefined();
  });
});
