/**
 * The agent-confirm gate's token (operator ruling 2026-10-20): a token runs the
 * exact command it was issued for once, in that folder and that run, while the
 * targets are as they were; anything else gets a fresh confirm-required.
 * Real folders under the test's temp root, so a replaced or swapped target is
 * a real one.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeCompleteShellCommand } from "../../infra/exec-approvals-allowlist.js";
import { runExecConfirmGate, type ExecConfirmGateOutcome } from "./gate.js";
import { resolveHardStopAnchors } from "./hard-stops.js";
import { buildConfirmRequiredResult } from "./result.js";
import {
  clearConfirmTokensForTest,
  consumeConfirmToken,
  EXEC_CONFIRM_TOKEN_TTL_MS,
  issueConfirmToken,
  MAX_LIVE_TOKENS_PER_SESSION,
} from "./tokens.js";

let root: string;
let workspace: string;
let clock: number;

async function gate(
  command: string,
  options: { token?: string; cwd?: string; runId?: string; sessionKey?: string } = {},
): Promise<ExecConfirmGateOutcome> {
  const cwd = options.cwd ?? workspace;
  const offered = options.token;
  const env = { HOME: path.join(root, "home"), PATH: process.env.PATH };
  return await runExecConfirmGate(
    {
      line: { command, segments: analyzeCompleteShellCommand({ command, cwd, env, platform: "linux" }) },
      context: { cwd, env, platform: "linux" },
      workspaceRoots: [workspace],
      sessionKey: options.sessionKey ?? "agent:main:main",
      runId: options.runId ?? "run-1",
      ...(offered ? { presented: { token: offered, reason: "clearing the old build" } } : {}),
    },
    {
      now: () => clock,
      anchors: async () =>
        await resolveHardStopAnchors(
          { HOME: path.join(root, "home"), PLAYER_ONE_STATE_DIR: path.join(root, "state") },
          () => path.join(root, "home"),
        ),
    },
  );
}

async function tokenFor(command: string, options: { cwd?: string } = {}): Promise<string> {
  const first = await gate(command, options);
  if (first.kind !== "required") {
    throw new Error(`expected confirm-required for ${command}, got ${first.kind}`);
  }
  return first.payload.confirm.token;
}

function refusalOf(outcome: ExecConfirmGateOutcome): string | undefined {
  return outcome.kind === "required" ? outcome.payload.tokenNotAccepted : undefined;
}

describe.skipIf(process.platform === "win32")("the agent-confirm token", () => {
  beforeEach(async () => {
    clearConfirmTokensForTest();
    clock = 1_000_000;
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-exec-confirm-")));
    workspace = path.join(root, "workspace");
    await fs.mkdir(path.join(workspace, "build", "sub"), { recursive: true });
    await fs.mkdir(path.join(workspace, "other"), { recursive: true });
    await fs.writeFile(path.join(workspace, "build", "a.txt"), "a");
  });

  afterEach(async () => {
    clearConfirmTokensForTest();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("does not run a recursive forced delete without a token, and hands the agent one", async () => {
    const first = await gate("rm -rf build");

    expect(first.kind).toBe("required");
    if (first.kind !== "required") {
      return;
    }
    expect(first.payload).toMatchObject({
      status: "confirm-required",
      class: "recursive-force-delete",
      command: "rm -rf build",
      cwd: workspace,
      targets: [{ operand: "build", path: path.join(workspace, "build"), type: "directory", inWorkspace: true }],
    });
    expect(first.payload.confirm.token).toMatch(/^confirm-/u);
    expect(first.payload.checklist.length).toBeGreaterThan(0);
  });

  it("lets nothing else through: a line with no confirm class passes", async () => {
    expect((await gate("rm -r build")).kind).toBe("pass");
    expect((await gate("ls -la")).kind).toBe("pass");
  });

  it("runs the exact command once with a valid token, and the same token again is refused", async () => {
    const token = await tokenFor("rm -rf build");

    const confirmed = await gate("rm -rf build", { token });
    expect(confirmed.kind).toBe("confirmed");
    if (confirmed.kind === "confirmed") {
      expect(confirmed.run).toMatchObject({
        reason: "clearing the old build",
        targets: [path.join(workspace, "build")],
      });
    }

    const again = await gate("rm -rf build", { token });
    expect(again.kind).toBe("required");
    expect(refusalOf(again)).toContain("already used");
  });

  it.each([
    ["another command", { command: "rm -rf other" }, "different command"],
    ["another working directory", { cwd: "other" }, "different working directory"],
    ["another run", { runId: "run-2" }, "another run"],
    ["another session", { sessionKey: "agent:main:other" }, "another run"],
  ])("refuses a token presented for %s, and spends it", async (_label, change, words) => {
    const token = await tokenFor("rm -rf build");
    const cwd = "cwd" in change ? path.join(workspace, change.cwd) : undefined;

    const presented = await gate("command" in change ? change.command : "rm -rf build", {
      token,
      ...(cwd ? { cwd } : {}),
      ...("runId" in change ? { runId: change.runId } : {}),
      ...("sessionKey" in change ? { sessionKey: change.sessionKey } : {}),
    });
    expect(presented.kind).toBe("required");
    expect(refusalOf(presented)).toContain(words);

    // Spent: the right command no longer takes it either.
    const original = await gate("rm -rf build", { token });
    expect(refusalOf(original)).toContain("already used");
  });

  it("refuses an expired token and issues a fresh one", async () => {
    const token = await tokenFor("rm -rf build");
    clock += EXEC_CONFIRM_TOKEN_TTL_MS;

    const late = await gate("rm -rf build", { token });

    expect(refusalOf(late)).toContain("expired");
    expect(late.kind === "required" && late.payload.confirm.token).not.toBe(token);
  });

  it("asks again when a target was replaced between the calls", async () => {
    const token = await tokenFor("rm -rf build");
    // A new folder made while the old one still exists has another inode.
    await fs.rename(path.join(workspace, "build"), path.join(workspace, "build.old"));
    await fs.mkdir(path.join(workspace, "build"));

    const presented = await gate("rm -rf build", { token });

    expect(refusalOf(presented)).toContain("targets changed");
  });

  it("asks again when a target was swapped for a symlink between the calls", async () => {
    const token = await tokenFor("rm -rf build");
    await fs.rename(path.join(workspace, "build"), path.join(workspace, "build.old"));
    await fs.symlink(path.join(workspace, "other"), path.join(workspace, "build"));

    const presented = await gate("rm -rf build", { token });

    expect(presented.kind).toBe("required");
    expect(refusalOf(presented)).toContain("targets changed");
    expect(presented.kind === "required" && presented.payload.targets[0]).toMatchObject({
      type: "symlink",
      symlinkTo: path.join(workspace, "other"),
    });
  });

  it("asks again when a pattern matches something new between the calls", async () => {
    const token = await tokenFor("rm -rf bu*");
    await fs.mkdir(path.join(workspace, "bundle"));

    expect(refusalOf(await gate("rm -rf bu*", { token }))).toContain("targets changed");
  });

  it("lets one session retire only its own oldest tokens, never another session's", () => {
    const binding = (sessionKey: string) => ({
      classId: "recursive-force-delete" as const,
      command: "rm -rf build",
      cwd: workspace,
      sessionKey,
      runId: "run-1",
      fingerprint: "f",
    });
    const theirs = issueConfirmToken(binding("agent:other:main"), clock).token;
    // More than the store's whole bound (512): before the per-session cap,
    // this flood retired the other session's token first.
    const mine = Array.from({ length: 600 }, () => issueConfirmToken(binding("agent:main:main"), clock).token);

    expect(consumeConfirmToken(theirs, binding("agent:other:main"), clock)).toEqual({ ok: true });
    expect(consumeConfirmToken(mine[0] ?? "", binding("agent:main:main"), clock)).toEqual({
      ok: false,
      refusal: "unknown-or-used",
    });
    expect(consumeConfirmToken(mine.at(-1) ?? "", binding("agent:main:main"), clock)).toEqual({ ok: true });
    expect(
      mine
        .slice(-MAX_LIVE_TOKENS_PER_SESSION, -1)
        .every((token) => consumeConfirmToken(token, binding("agent:main:main"), clock).ok),
    ).toBe(true);
  });

  it("confirms a dashed glob without throwing Invalid escape (T-204046e3d458)", async () => {
    await fs.writeFile(path.join(workspace, "cpa-src-main.go"), "package main");
    const env = { HOME: path.join(root, "home"), PATH: process.env.PATH, W: workspace };
    const command = 'rm -f "$W"/cpa-src-*.go';
    const outcome = await runExecConfirmGate(
      {
        line: { command, segments: analyzeCompleteShellCommand({ command, cwd: workspace, env, platform: "linux" }) },
        context: { cwd: workspace, env, platform: "linux" },
        workspaceRoots: [workspace],
        sessionKey: "agent:main:main",
        runId: "run-1",
      },
      {
        now: () => clock,
        anchors: async () =>
          await resolveHardStopAnchors(
            { HOME: path.join(root, "home"), PLAYER_ONE_STATE_DIR: path.join(root, "state") },
            () => path.join(root, "home"),
          ),
      },
    );

    expect(outcome.kind).toBe("required");
    if (outcome.kind === "required") {
      expect(outcome.payload.targets).toMatchObject([
        { path: path.join(workspace, "cpa-src-main.go"), inWorkspace: true },
      ]);
      expect(outcome.payload.confirm.token).toMatch(/^confirm-/u);
    }
  });

  it("checks the targets again before a card's answer runs the command", async () => {
    const token = await tokenFor("rm -rf build");
    const confirmed = await gate("rm -rf build", { token });
    if (confirmed.kind !== "confirmed") {
      throw new Error(`expected confirmed, got ${confirmed.kind}`);
    }
    expect(await confirmed.run.stillAsConfirmed()).toBe(true);

    await fs.rename(path.join(workspace, "build"), path.join(workspace, "build.old"));
    await fs.symlink(root, path.join(workspace, "build"));

    expect(await confirmed.run.stillAsConfirmed()).toBe(false);
  });

  it("answers held wrapper and here-string forms with confirm-required, never a flat refusal (T-1214-exec-guard-wrapper-gaps)", async () => {
    for (const command of [
      "docker exec c sh -c 'rm -rf build'",
      "kubectl exec pod -- sh -c 'rm -rf build'",
      "su -c 'rm -rf build'",
      "runuser -u x -- sh -c 'rm -rf build'",
      "flock /tmp/l -c 'rm -rf build'",
      'bash <<<"rm -rf build"',
    ]) {
      const first = await gate(command);
      expect(first.kind, command).toBe("required");
      if (first.kind !== "required") {
        continue;
      }
      const { token } = first.payload.confirm;
      const second = await gate(command, { token });
      expect(second.kind, `${command} confirm`).toBe("confirmed");
    }
  });

  it("lets plain non-recursive rm -f ~/path pass while keeping recursive variants held (T-1210)", async () => {
    expect((await gate("rm -f ~/run-logs/hold-check.marker")).kind).toBe("pass");
    expect((await gate("id=check; rm -f ~/run-logs/hold-$id.marker")).kind).toBe("pass");
    expect((await gate("bash -c 'rm -f ~/run-logs/hold-check.marker'")).kind).toBe("pass");
    expect((await gate("rm -rf ~/run-logs/hold-check.marker")).kind).toBe("required");
    expect((await gate("rm -fr ~/run-logs/hold-check.marker")).kind).toBe("required");
    expect((await gate("rm -r -f ~/run-logs/hold-check.marker")).kind).toBe("required");
  });

  it("lists the target of Ops' here-document line, held only by the operator's $HOME rule (mai, 2026-12-18)", async () => {
    // Text in the quoted bodies (`\S*`, `%S`, a sentence ending `printed).`)
    // made `S` unknown, so the reply listed no target at all.
    const command = [
      "set -u; S=$HOME/scratch; ",
      "cat > $S/seen.py <<'EOF'",
      "# Prints counts only (the log carries query text: never printed).",
      "P = re.search(r'POST (/search\\?\\S*)', LINE).group(1)",
      'print("start", time.strftime("%H:%M:%S"))',
      "EOF",
      "python3 -m py_compile $S/seen.py && echo ok; rm -f $S/__pycache__/seen.cpython-*.pyc 2>/dev/null; date",
    ].join("\n");
    const first = await gate(command);

    expect(first.kind).toBe("required");
    if (first.kind !== "required") {
      return;
    }
    expect(first.payload.unresolved).toEqual([]);
    expect(first.payload.targets).toEqual([
      expect.objectContaining({
        operand: "$S/__pycache__/seen.cpython-*.pyc",
        path: path.join(root, "home", "scratch", "__pycache__", "seen.cpython-*.pyc"),
        exists: false,
      }),
    ]);
  });

  it.each([
    "S=$PWD/build\nsource /dev/stdin <<'EOF'\nS=/\nEOF\nrm -rf \"$S\"",
    "S=$PWD/build\n. /dev/stdin <<'EOF'\nS=/\nEOF\nrm -rf \"$S\"",
    'S=$PWD/build; eval "$(cat <<\'EOF\'\nS=/\nEOF\n)"; rm -rf "$S"',
  ])("leaves %j unresolved: a body the shell runs can set the name", async (command) => {
    const first = await gate(command);

    expect(first.kind).toBe("required");
    if (first.kind !== "required") {
      return;
    }
    expect(first.payload.targets).toEqual([]);
    expect(first.payload.unresolved.map((entry) => entry.operand)).toContain('"$S"');
  });

  it("keeps the lead line on one line when an unresolved operand spans lines", async () => {
    const first = await gate('rm -rf "$1\nfoo"');

    expect(first.kind).toBe("required");
    if (first.kind !== "required") {
      return;
    }
    const text = buildConfirmRequiredResult(first.payload).content[0];
    const whole = text?.type === "text" ? text.text : "";
    expect(whole.indexOf("\n")).toBe(whole.indexOf("\n{"));
  });

  it("says in its lead line why no target is listed, never an empty list alone", async () => {
    const first = await gate('rm -rf "$1"');

    expect(first.kind).toBe("required");
    if (first.kind !== "required") {
      return;
    }
    expect(first.payload.targets).toEqual([]);
    const text = buildConfirmRequiredResult(first.payload).content[0];
    expect(text).toMatchObject({ type: "text" });
    const lead = text?.type === "text" ? (text.text.split("\n")[0] ?? "") : "";
    expect(lead).toContain("No target is listed, because");
    expect(lead).toContain(first.payload.unresolved[0]?.reason ?? "(none)");
  });

  it("does not call a plain delete recursive when the line could not be read (mai, 2026-12-23)", async () => {
    const first = await gate("a=$(mktemp); (echo ok); rm -f $a");

    expect(first.kind).toBe("required");
    if (first.kind !== "required") {
      return;
    }
    const text = buildConfirmRequiredResult(first.payload).content[0];
    expect(text?.type === "text" ? text.text : "").toMatch(
      /^This is a delete in a line that could not be read in full, so it did not run and nobody was asked\./u,
    );
  });

  it("names no reason in the lead line when targets are listed", async () => {
    const first = await gate("rm -rf build");

    expect(first.kind).toBe("required");
    if (first.kind !== "required") {
      return;
    }
    const text = buildConfirmRequiredResult(first.payload).content[0];
    expect(text?.type === "text" ? text.text : "").not.toContain("No target is listed");
  });

  it("qualifies local folder lookups for ssh (quoted and unquoted) and container exec without changing checks or hard stops", async () => {
    const notice =
      "Part of this command may run on another machine or in a container, and what is said about folders below was looked up on Arc's own machine only.";

    // Unquoted ssh and container exec: targets not found locally omit `exists: false` and explain why.
    for (const command of [
      "ssh deploy@remote-box rm -rf /srv/app/build-not-on-this-host",
      "docker exec app-box rm -rf /app/build-not-on-this-host",
      "docker compose -f compose.yml exec -T web rm -rf /app/build-not-on-this-host",
      "podman exec app-box rm -rf /app/build-not-on-this-host",
      "kubectl -n prod exec pod -c app -- rm -rf /app/build-not-on-this-host",
    ]) {
      const first = await gate(command);
      expect(first.kind, command).toBe("required");
      if (first.kind !== "required") {
        continue;
      }
      expect(first.payload.localLookupNote, command).toBe(notice);
      expect(first.payload.targets[0]?.exists, command).toBeUndefined();
      expect(first.payload.targets[0]?.localLookup, command).toBe(
        "not found on Arc's own machine; may exist where the command runs",
      );

      const block = buildConfirmRequiredResult(first.payload).content[0];
      const whole = block?.type === "text" ? block.text : "";
      const lead = whole.split("\n")[0] ?? "";
      expect(whole.indexOf("\n"), command).toBe(whole.indexOf("\n{"));
      expect(lead, command).toMatch(/^This is a recursive forced delete, so it did not run and nobody was asked\. /u);
      expect(lead, command).toContain(notice);

      const { token } = first.payload.confirm;
      const second = await gate(command, { token });
      expect(second.kind, `${command} confirm`).toBe("confirmed");
    }

    // Quoted ssh and container `sh -c`: still carry the front notice on the lead line and payload.
    for (const command of [
      "ssh deploy@remote-box 'rm -rf /srv/app/build-not-on-this-host'",
      "docker exec app-box sh -c 'rm -rf /app/build-not-on-this-host'",
    ]) {
      const first = await gate(command);
      expect(first.kind, command).toBe("required");
      if (first.kind !== "required") {
        continue;
      }
      expect(first.payload.localLookupNote, command).toBe(notice);
      const block = buildConfirmRequiredResult(first.payload).content[0];
      const whole = block?.type === "text" ? block.text : "";
      expect(whole.indexOf("\n"), command).toBe(whole.indexOf("\n{"));
      expect(whole.split("\n")[0] ?? "", command).toContain(notice);

      const { token } = first.payload.confirm;
      const second = await gate(command, { token });
      expect(second.kind, `${command} confirm`).toBe("confirmed");
    }

    // Plain local deletes (existing and missing) keep `exists` and omit the remote notice.
    const localExisting = await gate("rm -rf build");
    expect(localExisting.kind).toBe("required");
    if (localExisting.kind === "required") {
      expect(localExisting.payload.localLookupNote).toBeUndefined();
      expect(localExisting.payload.targets[0]).toMatchObject({ exists: true });
      const block = buildConfirmRequiredResult(localExisting.payload).content[0];
      expect(block?.type === "text" ? block.text : "").not.toContain("another machine");
    }

    const localMissing = await gate("rm -rf missing-local-folder");
    expect(localMissing.kind).toBe("required");
    if (localMissing.kind === "required") {
      expect(localMissing.payload.localLookupNote).toBeUndefined();
      expect(localMissing.payload.targets[0]).toMatchObject({ exists: false });
      expect(localMissing.payload.targets[0]?.localLookup).toBeUndefined();
      const block = buildConfirmRequiredResult(localMissing.payload).content[0];
      expect(block?.type === "text" ? block.text : "").not.toContain("another machine");
    }

    // Hard stops stay unchanged.
    for (const stopped of ["rm -rf /", "rm -rf ~", "ssh deploy@remote-box rm -rf /", "docker exec app-box rm -rf /"]) {
      expect((await gate(stopped)).kind, stopped).toBe("refused");
    }
  });
});
