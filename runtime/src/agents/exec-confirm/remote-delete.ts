import { analyzeCompleteShellCommand } from "../../infra/exec-approvals-allowlist.js";
import { findExecConfirmClass } from "./classes.js";
import type { ConfirmFacts } from "./confirm-facts.js";
import { hardStopMessage } from "./gate.js";
import { collectOperands } from "./operands.js";
import { RECURSIVE_FORCE_DELETE } from "./recursive-force-delete.js";
import { buildConfirmRequiredPayload, type ConfirmRequiredPayload } from "./result.js";
import { consumeConfirmToken, issueConfirmToken } from "./tokens.js";
import type { UnresolvedOperand } from "./types.js";

/**
 * The confirm step for a recursive forced delete that runs on a paired computer (Sidekick). It reads the command's
 * text only: nothing on this machine's disk says anything about the other computer's folders, so the answer lists
 * the targets as written and says they were not looked at. Which check reads the text depends on the shell that
 * will run it. A POSIX shell gets the detector Arc's own machine uses. PowerShell and cmd get only the forms
 * below: reading their text with the POSIX scan would hold ordinary lines that use `$names`. Text handed to
 * `powershell -Command`, to `cmd /c`, or typed into a shell that is already running is not read.
 */

const NOT_LOOKED_AT = "The folders are on the other computer and were not looked at from here.";
const WINDOWS_SHELLS = new Set(["pwsh", "powershell", "cmd"]);
const POWERSHELL_DELETES = new Set(["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"]);
const WORDS = /"([^"]*)"|'([^']*)'|(?<![^\s,;&|(){}])(#[^\r\n]*)|[;&|(){}\r\n]+|[^\s,;&|(){}]+/gu;
const SEPARATORS = /^[;&|(){}\r\n]+$/u;
/** The root, a drive's root, and a home folder named in full, after `named` has flattened the slashes. */
const NAMED_IN_FULL = [
  /^(?:|[a-z]:)$/iu,
  /^(?:~|\$home|\$\{home\}|%userprofile%|\$env:(?:userprofile|home))$/iu,
  /^(?:\/root|\/home\/[^/]+|\/users\/[^/]+|[a-z]:\/users\/[^/]+)$/iu,
];

export type RemoteDeleteOutcome =
  | { kind: "pass" | "confirmed" }
  | { kind: "refused"; classId: string; message: string }
  | { kind: "required"; payload: ConfirmRequiredPayload };

type Found = { label: string; targets: string[]; unresolved: UnresolvedOperand[] };

/** The word as written when it names the root or a home folder in full, else undefined. */
function named(word: string): string | undefined {
  const plain = word.replace(/^["']|["']$/gu, "").trim();
  const flat = plain
    .replaceAll("\\", "/")
    .replace(/\/+/gu, "/")
    .replace(/\/\.?$/u, "");
  return plain !== "" && NAMED_IN_FULL.some((rule) => rule.test(flat)) ? plain : undefined;
}

/**
 * The words of each simple command, quotes taken off. A new line, `;`, `&`, `|`, a brace or a parenthesis outside
 * quotes ends one, as does a `,` between words; a line ending in a backtick (PowerShell) or `^` (cmd) goes on; a `#`
 * comment is skipped. Dropped before the program: an assignment, cmd's `if exist <path>`, `do`, `else`. `-Path:x` is `-Path x`.
 */
function commandsOf(text: string): string[][] {
  const commands: string[][] = [[]];
  const joined = text.replace(/[`^]\r?\n/gu, " ");
  const bare = joined
    .replace(/\$\w+\s*[-+*/]?=\s*/gu, "")
    .replace(/\bif\s+(?:not\s+)?exist\s+(?:"[^"]*"|\S+)\s+/giu, "")
    .replace(/\b(?:do|else)\s+(?=[a-z@])/giu, "")
    .replace(/(-(?:literal)?path):/giu, "$1 ");
  for (const match of bare.matchAll(WORDS)) {
    if (SEPARATORS.test(match[0])) {
      commands.push([]);
    } else if (match[3] === undefined) {
      commands.at(-1)?.push(match[1] ?? match[2] ?? match[0]);
    }
  }
  return commands;
}

/** What `wsl` or `bash` is handed: a `-c` script, or the command itself, read as POSIX text with its quotes kept. */
function posixHandedTo(program: string, args: string[]): Found | null {
  const rest = program === "wsl" ? [...args] : [program, ...args];
  while (program === "wsl" && rest[0]?.startsWith("-")) {
    rest.splice(0, /^(?:-d|-u|--distribution|--user|--cd)$/u.test(rest[0]) ? 2 : 1);
  }
  if (!/^(?:bash|sh|zsh)$/u.test(rest[0] ?? "")) {
    return posixDeletes(rest.map((word) => (/\s/u.test(word) ? `'${word}'` : word)).join(" "), "linux");
  }
  const script = rest[rest.findIndex((word) => /^-[a-z]*c$/u.test(word)) + 1];
  return script ? posixDeletes(script, "linux") : null;
}

/** PowerShell's delete with both recurse and force, cmd's `rd /s /q`, and a literal `rm -rf` given to `wsl` or `bash`. */
function windowsDeletes(command: string): Found | null {
  const operands: string[] = [];
  let matched = false;
  const isFlag = (word: string) => /^-[a-z]/iu.test(word) || /^(?:\/[a-z])+$/iu.test(word);
  for (const [first = "", ...args] of commandsOf(command)) {
    // The program by its own name: `Microsoft.PowerShell.Management\Remove-Item` and `C:\Windows\System32\wsl.exe` too.
    const program = first
      .toLowerCase()
      .replace(/^.*[\\/]/u, "")
      .replace(/^@|\.exe$/gu, "");
    if (POWERSHELL_DELETES.has(program)) {
      // `-Recurse:$false` switches it off; `/s/q` is two cmd switches.
      const flags = args
        .filter(isFlag)
        .filter((word) => !/:(?:\$false|0)$/iu.test(word))
        .flatMap((word) =>
          word.startsWith("-")
            ? [word.toLowerCase().split(":")[0] ?? ""]
            : (word.toLowerCase().match(/\/[a-z]/gu) ?? []),
        );
      const recurse = flags.some((flag) => flag.length >= 2 && "-recurse".startsWith(flag));
      const force = flags.some((flag) => flag.length >= 3 && "-force".startsWith(flag));
      const quietTree = ["rd", "rmdir"].includes(program) && flags.includes("/s") && flags.includes("/q");
      if ((recurse && force) || quietTree) {
        matched = true;
        operands.push(...args.filter((word) => !isFlag(word)));
      }
    } else if (program === "wsl" || program === "bash") {
      const handed = posixHandedTo(program, args);
      matched ||= handed !== null;
      operands.push(...(handed?.targets ?? []));
    }
  }
  return matched ? { label: "recursive forced delete", targets: operands, unresolved: [] } : null;
}

/** The existing detector on the command's text. Operands are listed as written: their values are the other computer's. */
function posixDeletes(command: string, platform: string | undefined): Found | null {
  const os = platform === "darwin" ? "darwin" : "linux";
  const line = { command, segments: analyzeCompleteShellCommand({ command, cwd: "", env: {}, platform: os }) };
  const cls = findExecConfirmClass(line);
  if (!cls) {
    return null;
  }
  const scan = collectOperands(cls, line, { cwd: "", env: {}, platform: os });
  return { label: cls.labelOf(line), targets: scan.refs.map((ref) => ref.word), unresolved: scan.unresolved };
}

export function runRemoteDeleteGate(
  input: {
    command: string;
    /** The paired computer's id: the token is bound to it. */
    computer: string;
    /** The shell that will run the command: the one asked for, else the last one seen there. */
    shell?: string;
    platform?: string;
    workdir?: string;
    sessionKey: string;
    runId: string;
    presented?: { token: string };
  },
  now: () => number = Date.now,
): RemoteDeleteOutcome {
  const shell = input.shell?.trim().toLowerCase();
  const platform = input.platform?.trim().toLowerCase() || undefined;
  // A computer that says neither which shell nor which system it has gets both readings.
  const windows = shell ? WINDOWS_SHELLS.has(shell) : platform?.startsWith("win");
  const found =
    (windows === false ? null : windowsDeletes(input.command)) ??
    (windows === true ? null : posixDeletes(input.command, platform));
  if (!found) {
    return { kind: "pass" };
  }
  const stop = [...found.targets, ...found.unresolved.map((entry) => entry.operand)].map(named).find(Boolean);
  if (stop) {
    return {
      kind: "refused",
      classId: RECURSIVE_FORCE_DELETE.id,
      message: hardStopMessage(found.label, `${stop} is the root or a home folder of the other computer`),
    };
  }
  const cwd = input.workdir ?? "";
  const binding = {
    classId: RECURSIVE_FORCE_DELETE.id,
    command: input.command,
    cwd,
    computer: input.computer,
    sessionKey: input.sessionKey,
    runId: input.runId,
    // The facts are the command's own text, which the token is bound to already.
    fingerprint: "",
  };
  const spent = input.presented ? consumeConfirmToken(input.presented.token, binding, now()) : undefined;
  if (spent?.ok) {
    return { kind: "confirmed" };
  }
  const issuedAt = now();
  const { token, expiresAtMs } = issueConfirmToken(binding, issuedAt);
  const facts: ConfirmFacts = { targets: [], unresolved: found.unresolved, extraCare: true, fingerprint: "" };
  const payload = buildConfirmRequiredPayload({
    cls: RECURSIVE_FORCE_DELETE,
    label: found.label,
    command: input.command,
    cwd,
    facts,
    token,
    expiresAtMs,
    now: issuedAt,
    ...(spent ? { refusal: spent.refusal } : {}),
  });
  const targets = found.targets.map((word) => ({ operand: word, path: word, inWorkspace: false }));
  return { kind: "required", payload: { ...payload, localLookupNote: NOT_LOOKED_AT, targets } };
}
