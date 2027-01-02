import { beforeEach, describe, expect, it } from "vitest";
import { runRemoteDeleteGate, type RemoteDeleteOutcome } from "./remote-delete.js";
import {
  clearConfirmTokensForTest,
  consumeConfirmToken as consumeExecToken,
  issueConfirmToken as issueExecToken,
} from "./tokens.js";

const BASE = { computer: "pc-1", sessionKey: "agent:main:chat", runId: "run-1" };

function ask(command: string, extra: Partial<Parameters<typeof runRemoteDeleteGate>[0]> = {}): RemoteDeleteOutcome {
  return runRemoteDeleteGate({ ...BASE, command, platform: "linux", ...extra });
}

function tokenOf(outcome: RemoteDeleteOutcome): string {
  if (outcome.kind !== "required") {
    throw new Error(`expected confirm-required, got ${outcome.kind}`);
  }
  return outcome.payload.confirm.token;
}

function refusalOf(outcome: RemoteDeleteOutcome): string | undefined {
  return outcome.kind === "required" ? outcome.payload.tokenNotAccepted : undefined;
}

const WINDOWS = { platform: "windows", shell: "powershell" };

beforeEach(() => {
  clearConfirmTokensForTest();
});

describe("a recursive forced delete on a paired computer, in a POSIX shell", () => {
  it("asks first, lists the targets as written and says they were not looked at", () => {
    const outcome = ask("rm -rf build dist/*");
    expect(outcome.kind).toBe("required");
    if (outcome.kind !== "required") {
      return;
    }
    expect(outcome.payload.localLookupNote).toContain("on the other computer and were not looked at from here");
    expect(outcome.payload.targets.map((target) => target.operand)).toEqual(["build", "dist/*"]);
    for (const target of outcome.payload.targets) {
      expect(target).not.toHaveProperty("exists");
      expect(target).not.toHaveProperty("contents");
    }
  });

  it("runs the second call that carries the token, once", () => {
    const token = tokenOf(ask("rm -rf build"));
    expect(ask("rm -rf build", { presented: { token } }).kind).toBe("confirmed");
    expect(refusalOf(ask("rm -rf build", { presented: { token } }))).toContain("unknown or was already used");
  });

  it("asks again for a changed command or a changed folder", () => {
    const token = tokenOf(ask("rm -rf build"));
    expect(refusalOf(ask("rm -rf other", { presented: { token } }))).toContain("different command");
    const next = tokenOf(ask("rm -rf build"));
    expect(refusalOf(ask("rm -rf build", { presented: { token: next }, workdir: "/srv" }))).toContain(
      "different working directory",
    );
  });

  it("does not open a delete on another computer with a token for this one", () => {
    const token = tokenOf(ask("rm -rf build"));
    const other = ask("rm -rf build", { computer: "pc-2", presented: { token } });
    expect(refusalOf(other)).toContain("different computer");
  });

  it("does not take a token issued for Arc's own machine, nor give one that opens a delete there", () => {
    const own = {
      classId: "recursive-force-delete",
      command: "rm -rf build",
      cwd: "",
      fingerprint: "",
      sessionKey: BASE.sessionKey,
      runId: BASE.runId,
    } as const;
    const { token: ownToken } = issueExecToken(own, Date.now());
    expect(refusalOf(ask("rm -rf build", { presented: { token: ownToken } }))).toContain("different computer");
    const remoteToken = tokenOf(ask("rm -rf build"));
    expect(consumeExecToken(remoteToken, own, Date.now())).toEqual({ ok: false, refusal: "other-computer" });
  });

  it("lets a delete that is not both recursive and forced run at once", () => {
    for (const command of ["rm file.txt", "rm -r dir", "rm -f x", "ls -la", "echo $HOME"]) {
      expect(ask(command).kind, command).toBe("pass");
    }
  });

  it("asks for a delete the Windows computer's POSIX shell runs", () => {
    expect(ask("rm -rf build", { platform: "windows", shell: "bash" }).kind).toBe("required");
  });
});

describe("a recursive forced delete on a paired computer, in PowerShell or cmd", () => {
  it("asks for PowerShell's delete with recurse and force, long and short", () => {
    for (const command of [
      "Remove-Item -Recurse -Force C:\\work\\old",
      "remove-item -r -fo old",
      "rm -Recurse -Force old",
      "ri -rec -for old",
      "Remove-Item old -Force -Recurse:$true",
      "Get-ChildItem; del -Recurse -Force old",
    ]) {
      expect(ask(command, WINDOWS).kind, command).toBe("required");
    }
  });

  it("asks for a delete on the next line, after a continued line, or inside braces and parentheses", () => {
    for (const command of [
      "cd C:\\a\nRemove-Item -Recurse -Force x",
      "cd C:\\a\r\nRemove-Item -Recurse -Force x",
      "Remove-Item `\n  -Recurse `\n  -Force x",
      "if (Test-Path x) { Remove-Item x -Recurse -Force }",
      "if(Test-Path x){Remove-Item x -Recurse -Force}",
      "try { ri -r -fo x } catch {}",
    ]) {
      expect(ask(command, WINDOWS).kind, command).toBe("required");
    }
  });

  it("asks when the delete follows an assignment, the call operator or a module name", () => {
    for (const command of [
      "$null = Remove-Item -Recurse -Force x",
      "$null=Remove-Item -Recurse -Force x",
      "& Remove-Item -Recurse -Force x",
      "Microsoft.PowerShell.Management\\Remove-Item -Recurse -Force x",
    ]) {
      expect(ask(command, WINDOWS).kind, command).toBe("required");
    }
  });

  it("lists a quoted path with parentheses as one target", () => {
    const outcome = ask('Remove-Item -Recurse -Force "C:\\Program Files (x86)\\a"', WINDOWS);
    expect(outcome.kind === "required" && outcome.payload.targets.map((target) => target.operand)).toEqual([
      "C:\\Program Files (x86)\\a",
    ]);
  });

  it("does not join two lines that each hold one of the flags, nor read a switch given $false", () => {
    for (const command of [
      "Remove-Item -Recurse x\nRemove-Item -Force y",
      "Remove-Item -Recurse:$false -Force x",
      "Remove-Item -Recurse -Force:$false x",
      'Get-ChildItem "C:\\Program Files (x86)\\a"',
    ]) {
      expect(ask(command, WINDOWS).kind, command).toBe("pass");
    }
  });

  it("asks with no shell named on a Windows computer, whose default is PowerShell", () => {
    expect(ask("Remove-Item -Recurse -Force old", { platform: "windows" }).kind).toBe("required");
  });

  it("runs a delete with one of the two flags, and lines that only use $names", () => {
    for (const command of [
      "Remove-Item -Recurse old",
      "Remove-Item -Force old",
      "Remove-Item old",
      "rm -rf build",
      'foreach ($n in $names) { Write-Host "rm -rf $n" }',
      "Get-ChildItem $env:TEMP | Where-Object { $_.Name -like $pattern }",
    ]) {
      expect(ask(command, WINDOWS).kind, command).toBe("pass");
    }
  });

  it("asks for cmd's rd /s /q and not for a half of it", () => {
    expect(ask("rd /s /q C:\\work\\old", { platform: "windows", shell: "cmd" }).kind).toBe("required");
    expect(ask("rmdir /Q /S old", { platform: "windows", shell: "cmd" }).kind).toBe("required");
    expect(ask("rd /s old", { platform: "windows", shell: "cmd" }).kind).toBe("pass");
    for (const command of ["rd /s/q x", "if exist x rd /s /q x", 'if not exist "a b" rd /s /q x', "rd /s ^\n/q x"]) {
      expect(ask(command, { platform: "windows", shell: "cmd" }).kind, command).toBe("required");
    }
  });

  it("asks for a literal rm -rf handed to wsl or bash", () => {
    for (const command of ["wsl rm -rf ~/old", 'wsl -e bash -c "cd x; rm -rf build"', "bash -lc 'rm -rf build'"]) {
      expect(ask(command, WINDOWS).kind, command).toBe("required");
    }
    expect(ask("wsl ls -la", WINDOWS).kind).toBe("pass");
  });

  it("does not read text handed to powershell -Command or cmd /c, which is said openly", () => {
    expect(ask('powershell -Command "Remove-Item -Recurse -Force x"', WINDOWS).kind).toBe("pass");
    expect(ask('cmd /c "rd /s /q x"', WINDOWS).kind).toBe("pass");
    expect(ask("del /s /q x", WINDOWS).kind).toBe("pass");
    expect(ask("Get-ChildItem -Recurse | Remove-Item -Force", WINDOWS).kind).toBe("pass");
    expect(ask('[IO.Directory]::Delete("x", $true)', WINDOWS).kind).toBe("pass");
  });
});

describe("what is handed to wsl or bash", () => {
  it("does not read an rm -rf that is only text for another program", () => {
    for (const command of [
      'wsl echo "rm -rf /"',
      'wsl echo "rm -rf build"',
      'wsl git grep "rm -rf"',
      'wsl git commit -m "fix rm -rf guard"',
      `wsl bash -c 'echo "rm -rf /"'`,
    ]) {
      expect(ask(command, WINDOWS).kind, command).toBe("pass");
    }
  });

  it("asks for the delete itself, after wsl's own options, and keeps a quoted target whole", () => {
    for (const command of ["wsl -d Ubuntu rm -rf x", "wsl -u root -e rm -rf x", "wsl --cd /srv -- rm -rf x"]) {
      expect(ask(command, WINDOWS).kind, command).toBe("required");
    }
    const outcome = ask('wsl rm -rf "a b"', WINDOWS);
    expect(outcome.kind === "required" && outcome.payload.targets.map((target) => target.operand)).toEqual(["'a b'"]);
  });
});

describe("more of how agents write PowerShell and cmd", () => {
  const CMD = { platform: "windows", shell: "cmd" };

  it("asks for cmd's @-prefixed, looped and else-branch deletes", () => {
    for (const command of [
      "@rd /s /q x",
      "@rmdir /s /q x",
      "if exist x @rd /s /q x",
      "for /d %d in (*) do rd /s /q %d",
      "for /d %%d in (*) do rd /s /q %%d",
      "if not exist ok (echo no) else rd /s /q x",
    ]) {
      expect(ask(command, CMD).kind, command).toBe("required");
    }
  });

  it("reads both PowerShell and POSIX forms for a computer that names neither shell nor system", () => {
    for (const unknown of [{}, { platform: "" }, { platform: "  " }]) {
      for (const command of ["Remove-Item -Recurse -Force build", "rd /s /q build", "rm -rf build"]) {
        expect(ask(command, { platform: undefined, ...unknown }).kind, command).toBe("required");
      }
    }
    expect(ask("ls -la", { platform: undefined }).kind).toBe("pass");
  });

  it("finds the root and a home folder given as -Path:, in an array, or as $env:HOME", () => {
    for (const command of [
      "Remove-Item -Recurse -Force -Path:C:\\",
      'Remove-Item -Recurse -Force -LiteralPath:"C:\\Users\\bob"',
      "Remove-Item -Recurse -Force C:\\, D:\\temp",
      "Remove-Item -Recurse -Force ~, build",
      "Remove-Item -Recurse -Force $env:HOME",
    ]) {
      expect(ask(command, WINDOWS).kind, command).toBe("refused");
    }
    const outcome = ask('Remove-Item -Recurse -Force "a, b", c', WINDOWS);
    expect(outcome.kind === "required" && outcome.payload.targets.map((target) => target.operand)).toEqual([
      "a, b",
      "c",
    ]);
  });

  it("skips a # comment, but not a # inside a path", () => {
    for (const command of [
      "# (Remove-Item -Recurse -Force C:\\)\nGet-ChildItem",
      "# old; Remove-Item -Recurse -Force build\nGet-ChildItem",
      'Write-Host "ok" # (Remove-Item -Recurse -Force build)',
    ]) {
      expect(ask(command, WINDOWS).kind, command).toBe("pass");
    }
    expect(ask("# clean up\nRemove-Item -Recurse -Force x", WINDOWS).kind).toBe("required");
    const outcome = ask("Remove-Item -Recurse -Force C:\\dir#1", WINDOWS);
    expect(outcome.kind === "required" && outcome.payload.targets.map((target) => target.operand)).toEqual([
      "C:\\dir#1",
    ]);
  });
});

describe("what no confirmation unlocks on a paired computer", () => {
  it("refuses the root and a home folder named in full, in every spelling", () => {
    const refused: Array<[string, Partial<Parameters<typeof runRemoteDeleteGate>[0]>]> = [
      ["rm -rf /", {}],
      ["rm -rf /home/bob/", {}],
      ["rm -rf /Users/bob", {}],
      ["rm -rf /root", {}],
      ['rm -rf "$HOME"', {}],
      ["rm -rf ~", {}],
      ["Remove-Item -Recurse -Force C:\\", WINDOWS],
      ["Remove-Item -Recurse -Force C:\\Users\\bob\\", WINDOWS],
      ["Remove-Item -Recurse -Force $env:USERPROFILE", WINDOWS],
      ["Remove-Item -Recurse -Force ~", WINDOWS],
      ["rd /s /q c:\\", { platform: "windows", shell: "cmd" }],
      ["wsl rm -rf /", WINDOWS],
    ];
    for (const [command, extra] of refused) {
      const outcome = ask(command, extra);
      expect(outcome.kind, command).toBe("refused");
      if (outcome.kind === "refused") {
        expect(outcome.message).toContain("no confirmation unlocks");
      }
    }
  });

  it("only asks for what is inside a home folder, or holds the homes", () => {
    for (const command of ["rm -rf ~/*", "rm -rf /home", "rm -rf /Users", "rm -rf /home/bob/work", "rm -rf /tmp"]) {
      expect(ask(command).kind, command).toBe("required");
    }
    expect(ask("Remove-Item -Recurse -Force C:\\Users", WINDOWS).kind).toBe("required");
  });
});
