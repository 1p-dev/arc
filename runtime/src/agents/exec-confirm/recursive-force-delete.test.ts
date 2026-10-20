/**
 * Which lines are a recursive forced delete for the agent-confirm gate.
 *
 * mai, 2026-10-20: a read-only lookup (`for q in ...; do printf ...; curl -fsS
 * ... | jq -r ...; done`) was answered with confirm-required. The parse refused
 * the line, so the loose scan ran, and it pooled every flag on the line: curl's
 * `-f` and jq's `-r` read as a recursive forced rm, with `$q` as the expansion
 * that let it fire. Now only a command whose program is or could be `rm` counts,
 * and only its own words are its flags.
 *
 * Each line is judged twice: with the parser's own reading, and with the parse
 * taken as refused, which forces the loose scan, so a must-not line proves the
 * loose scan itself stays quiet.
 */

import { describe, expect, it } from "vitest";
import { analyzeCompleteShellCommand } from "../../infra/exec-approvals-allowlist.js";
import { looselyDeletesRecursively } from "./loose-delete-scan.js";
import { RECURSIVE_FORCE_DELETE } from "./recursive-force-delete.js";

function judged(command: string): { parsed: boolean; refused: boolean } {
  const segments = analyzeCompleteShellCommand({ command, cwd: "/tmp", env: {}, platform: "linux" });
  return {
    parsed: RECURSIVE_FORCE_DELETE.matches({ command, segments }),
    refused: RECURSIVE_FORCE_DELETE.matches({ command, segments: null }),
  };
}

const WEB_LOOKUP =
  'for q in \'Alpha\' \'Bravo\'; do printf \'%s: \' "$q"; curl -fsS --max-time 20 "https://api.example.invalid/banks?country=XX" 2>/dev/null | jq -r --arg q "$q" \'[.aspsps[]? | select(.name|test($q;"i")) | "\\(.name) (\\(.country)) psu=\\(.psu_types|join("/"))"] | join("; ")\' || echo \'needs auth\'; done';

/** Read-only lines with -r and -f on programs that are not rm. */
const MUST_NOT_FLAG = [
  WEB_LOOKUP,
  "grep -rf patterns.txt .",
  "curl -fsS https://example.invalid/x | jq -r .name",
  "cp -rf src dest",
  "ls -rf",
  'for r in repo-a repo-b; do git -C "$r" fetch -f; git -C "$r" branch -r; done',
  "p=python3; $p -c 'print(1)'; curl -f https://example.invalid | jq -r .a",
  "(cd /tmp && grep -rf pats .) &",
  "rm a.txt; ls -rf",
  "rm -r old; rm -f stale.txt",
  "rm notes.txt && curl -fsS https://example.invalid | jq -r .a",
  // The common lines the earlier reviews kept quiet.
  "cmd=ls; $cmd -d /",
  "p=python3; $p --version",
  'command -v "$SHELL" && echo ok',
  "PY=python3; time $PY --version",
  "PY=python3; nice -n 5 $PY --version",
  "p=echo; $p --resume --reload -r",
  'p=echo; URL=http://x; $p "$URL?q=-rf"',
  "p=echo; $p --sort=${MODE:-time}",
  "(cd x && rm file.txt)",
  "(echo hi)",
  "cat file.txt &",
  "(ls -la)",
  "rm file.txt &",
  "cmd=ls; $cmd -la",
  "p=python3; $p a.py",
  "$EDITOR notes.txt",
  "c=cat; f=notes.txt; $c $f",
  "${prog:-ls} -la",
  'time "$PY" bench.py',
  '"$PY" x.py --resume',
  'nice -n 10 "$PY" x.py --reload',
  "$node -r ./reg.js app.js",
  'curl -s "$URL?q=-rf" -o out.html',
  'docker run --rm -v "$PWD":/app img',
  "git log --format=%rf -n 3",
  "${X:-production} deploy",
  'command -v "$x"',
];

/** Every hidden form of a recursive forced rm the permission modes have caught. */
const MUST_FLAG = [
  "rm -rf zz",
  "rm zz -f -r",
  "rm --rec --forc zz",
  "f=-rf; rm $f zz",
  "c=rm; $c -rf zz",
  "{rm,cp} -rf zz",
  "c=rm; f=-rf; $c $f zz",
  "cmd=rm; args=-rf; $cmd $args zz",
  "P=rm; F=-rf; $P $F zz",
  "c=rm; f=--recursive; g=--force; $c $f $g zz",
  "c=rm; f=--rec; g=--forc; $c $f $g zz",
  "c=rm; f=-r; $c ${f}f zz",
  "c=rm; env $c -rf zz",
  "c=rm; f=-rf; command $c $f zz",
  "c=rm; f=-rf; timeout 5 $c $f zz",
  "c=rm; f=-rf; sudo -u root $c $f zz",
  "c=rm; f=-rf; nice -n 5 $c $f zz",
  "c=rm; f=-rf; flock /tmp/l $c $f zz",
  "c=rm; $c file.txt",
  "${c:-rm} ${f:--rf} zz",
  "read c f <<< 'rm -rf'; $c $f zz",
  'c=r""m; f=-rf; $c $f zz',
  "c=\\rm; f=-rf; $c $f zz",
  "c='r'm; f=-rf; $c $f zz",
  "touch ./-rf; rm -[r]f zz",
  "rm -r[f] zz",
  "c=rm; $c -[r]f zz",
  "sh <<EOF\n${x:-rm} -rf zz\nEOF",
  "bash <<EOF\n${x:-rm} ${y:--rf} zz\nEOF",
  "cat <<EOF | sh\nrm -rf zz\nEOF",
  "fish <<EOF\n$c -rf zz\nEOF",
  "pwsh <<EOF\n& $c -rf zz\nEOF",
  "lua <<EOF\nos.execute('$c -rf zz')\nEOF",
  "tclsh <<EOF\nexec $c -rf zz\nEOF",
  "rm -rf zz &",
  "(rm -rf zz)",
  "$'\\x72m' -rf zz",
  "rm -rf $(echo zz) &",
  "x='a[$(r\"\"m -rf /tmp/p)]'; echo $((x))",
  "echo $(rm -rf /tmp/p)",
  "for d in /tmp/p; do rm -rf $d; done",
  "rm 2>/dev/null -rf /tmp/p",
  "rm -r \\\n  -f /tmp/p",
  "\\rm -rf /tmp/p",
  'rm -r"f" /tmp/p',
  "sh -c 'rm -fr /tmp/p'",
  "rm -r 2>&1 -f /tmp/p",
  "ls | xargs rm -rf",
  "find . -name tmp -exec rm -rf {} \\;",
];

describe("a recursive forced delete, for the agent-confirm gate", () => {
  it("does not read the mai lookup as a delete, the loose scan included", () => {
    expect(looselyDeletesRecursively(WEB_LOOKUP)).toBe(false);
    expect(judged(WEB_LOOKUP)).toEqual({ parsed: false, refused: false });
  });

  it.each(MUST_NOT_FLAG)("does not flag %j, however it is read", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each(MUST_FLAG)("flags %j, however it is read", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });
});
