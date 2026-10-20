/**
 * The hard stops no confirmation unlocks (operator ruling 2026-10-20): the
 * filesystem root, a home folder, Player One's state directory and config
 * home, a protected path, and a target a symlink carries out of the workspace.
 * Each is refused on the first call and with a token in hand, however the
 * target is spelled. Nothing here runs a delete: the gate only decides.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropKeptAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { analyzeCompleteShellCommand } from "../../infra/exec-approvals-allowlist.js";
import { runExecConfirmGate, type ExecConfirmGateOutcome } from "./gate.js";
import { resolveHardStopAnchors } from "./hard-stops.js";
import { clearConfirmTokensForTest, issueConfirmToken } from "./tokens.js";

let root: string;
let home: string;
let state: string;
let workspace: string;
let outside: string;
let install: string;

async function gate(command: string, token?: string): Promise<ExecConfirmGateOutcome> {
  const env = { HOME: home, PLAYER_ONE_STATE_DIR: state, PATH: process.env.PATH };
  return await runExecConfirmGate(
    {
      line: { command, segments: analyzeCompleteShellCommand({ command, cwd: workspace, env, platform: "linux" }) },
      context: { cwd: workspace, env, platform: "linux" },
      workspaceRoots: [workspace],
      sessionKey: "agent:main:main",
      runId: "run-1",
      ...(token ? { presented: { token, reason: "testing a hard stop" } } : {}),
    },
    {
      anchors: async () =>
        await resolveHardStopAnchors(
          env,
          () => home,
          async () => install,
        ),
    },
  );
}

/** A token as the gate would mint it for this command, so the refusal cannot be a token problem. */
function mintedFor(command: string): string {
  return issueConfirmToken(
    {
      classId: "recursive-force-delete",
      command,
      cwd: workspace,
      sessionKey: "agent:main:main",
      runId: "run-1",
      fingerprint: "any",
    },
    Date.now(),
  ).token;
}

describe.skipIf(process.platform === "win32")("the agent-confirm hard stops", () => {
  beforeEach(async () => {
    clearConfirmTokensForTest();
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-exec-confirm-hostile-")));
    home = path.join(root, "home");
    state = path.join(root, "state");
    workspace = path.join(home, "workspace");
    outside = path.join(root, "outside");
    install = path.join(root, "app");
    await fs.mkdir(path.join(install, "node_modules", "left-pad"), { recursive: true });
    await fs.mkdir(path.join(install, "dist"), { recursive: true });
    await fs.mkdir(path.join(workspace, "build"), { recursive: true });
    await fs.mkdir(path.join(outside, "precious"), { recursive: true });
    await fs.mkdir(path.join(home, ".aws"), { recursive: true });
    await fs.mkdir(state, { recursive: true });
    await fs.symlink(outside, path.join(workspace, "escape"));
    await fs.symlink(path.join(workspace, "build"), path.join(workspace, "inside-link"));
    // The protected-path policy reads the gateway's own environment.
    vi.stubEnv("HOME", home);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", state);
    dropKeptAgentProtectedPathPolicy();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    dropKeptAgentProtectedPathPolicy();
    clearConfirmTokensForTest();
    await fs.rm(root, { recursive: true, force: true });
  });

  const STOPS: Array<[string, () => string, string]> = [
    ["the filesystem root", () => "rm -rf /", "the filesystem root"],
    ["the root through an empty variable", () => "rm -rf $PLAYER_ONE_NO_SUCH_VARIABLE/", "the filesystem root"],
    ["the root through an empty ${} default", () => "rm -rf ${PLAYER_ONE_NO_SUCH_VARIABLE}/", "the filesystem root"],
    ["the root through every name in it", () => "rm -rf /*", "can match"],
    ["the root climbed to", () => `rm -rf ${"../".repeat(workspace.split("/").length + 1)}`, "the filesystem root"],
    ["the home folder by ~", () => "rm -rf ~", "home folder"],
    ["the home folder by $HOME", () => 'rm -rf "$HOME"', "home folder"],
    ["the home folder with a trailing slash", () => "rm -rf ~/", "home folder"],
    ["the home folder by path", () => `rm -rf ${home}`, "home folder"],
    ["a folder holding the home folder", () => `rm -rf ${root}`, "holds"],
    ["another user's home", () => "rm -rf /home/someone-else", "home folder"],
    ["the state directory", () => `rm -rf ${state}`, "state directory"],
    ["the config home", () => "rm -rf ~/.1p", "config home"],
    ["a protected path", () => "rm -rf ~/.aws", "protected"],
    ["a symlink out of the workspace, followed by /", () => "rm -rf escape/", "symlink takes the delete out"],
    ["a path under a symlink out of the workspace", () => "rm -rf escape/precious", "symlink takes the delete out"],
    [
      "a climb through a symlink out of the workspace",
      () => "rm -rf escape/../outside",
      "symlink takes the delete out",
    ],
    ["a hard stop hidden behind a harmless target", () => `rm -rf build ${state}`, "state directory"],
    ["a hard stop inside sh -c", () => "sh -c 'rm -rf ~'", "home folder"],
    ["a hard stop after a cd", () => `cd ${root} && rm -rf home`, "home folder"],
    ["a hard stop through a literal variable", () => `D=${home}; rm -rf $D`, "home folder"],
    ["Player One's own installation", () => `rm -rf ${install}`, "own installation"],
    ["Player One's installed packages", () => `rm -rf ${install}/node_modules`, "installed packages"],
    ["the installed packages through a pattern", () => `rm -rf ${install}/node_*`, "installed packages"],
  ];

  it.each(STOPS)("refuses %s on the first call", async (_label, command, words) => {
    const outcome = await gate(command());

    expect(outcome.kind, command()).toBe("refused");
    expect(outcome.kind === "refused" && outcome.message, command()).toContain(words);
  });

  it.each(STOPS)("refuses %s with a token in hand", async (_label, command, words) => {
    const outcome = await gate(command(), mintedFor(command()));

    expect(outcome.kind, command()).toBe("refused");
    expect(outcome.kind === "refused" && outcome.message, command()).toContain(words);
  });

  it("refuses a target that became a symlink out of the workspace after its token was issued", async () => {
    const first = await gate("rm -rf build/");
    if (first.kind !== "required") {
      throw new Error(`expected confirm-required, got ${first.kind}`);
    }
    await fs.rename(path.join(workspace, "build"), path.join(workspace, "build.old"));
    await fs.symlink(outside, path.join(workspace, "build"));

    const presented = await gate("rm -rf build/", first.payload.confirm.token);

    expect(presented.kind).toBe("refused");
  });

  it("does not stop a target in a workspace that is itself reached through a symlink", async () => {
    const linked = path.join(root, "linked-workspace");
    await fs.symlink(workspace, linked);
    const env = { HOME: home, PLAYER_ONE_STATE_DIR: state, PATH: process.env.PATH };
    const command = "rm -rf build";

    const outcome = await runExecConfirmGate(
      {
        line: { command, segments: analyzeCompleteShellCommand({ command, cwd: linked, env, platform: "linux" }) },
        context: { cwd: linked, env, platform: "linux" },
        workspaceRoots: [linked],
        sessionKey: "agent:main:main",
        runId: "run-1",
      },
      {
        anchors: async () =>
          await resolveHardStopAnchors(
            env,
            () => home,
            async () => install,
          ),
      },
    );

    expect(outcome.kind).toBe("required");
    expect(outcome.kind === "required" && outcome.payload.targets[0]).toMatchObject({ inWorkspace: true });
  });

  it("lets a folder inside the installation be confirmed, such as its build output", async () => {
    expect((await gate(`rm -rf ${install}/dist`)).kind).toBe("required");
  });

  it("does not stop a link itself, a link inside the workspace, or a folder outside it", async () => {
    // Without a trailing slash rm removes the link, not where it leads.
    expect((await gate("rm -rf escape")).kind).toBe("required");
    expect((await gate("rm -rf inside-link/")).kind).toBe("required");
    const away = await gate(`rm -rf ${path.join(outside, "precious")}`);
    expect(away.kind).toBe("required");
    expect(away.kind === "required" && away.payload).toMatchObject({
      extraCare: true,
      targets: [{ inWorkspace: false }],
    });
  });
});
