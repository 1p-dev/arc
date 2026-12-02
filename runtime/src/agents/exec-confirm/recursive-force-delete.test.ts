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
 * mai, 2026-10-30: `TMPF=/tmp/...` then `rm -f "$TMPF"` at the end of a copy
 * was answered with confirm-required. Any rm argument from an expansion counted
 * as possibly `-rf`, though the line pinned its value; and the facts listed the
 * line's `scp`, `file` and `md5sum "$TMPF"` as "may be rm", taking their `$`
 * argument for a program. Now a parsed rm argument counts only when the line
 * does not pin it, read strictly, and only a word in the program's place is a
 * built program. The first version of that fix pinned through the loose scan's
 * values, and its review found real deletes cleared that way: the
 * PINNING_HOLES below. The same review found older gaps, closed the same day:
 * an rm past a launcher or a group (`sudo rm -f "$X"`, `{ rm -f $X; }`), code
 * handed to a shell (`bash -c "rm -f $X"`), `find -exec $c`, and a refused
 * line's loose reading, which pooled its values and now reads rm arguments as
 * strictly as a parsed line: OLDER_GAPS below.
 *
 * Each line is judged twice: with the parser's own reading, and with the parse
 * taken as refused, which forces the loose scan, so a must-not line proves the
 * loose scan itself stays quiet.
 */

import { describe, expect, it } from "vitest";
import { analyzeCompleteShellCommand } from "../../infra/exec-approvals-allowlist.js";
import { looselyDeletesRecursively } from "./loose-delete-scan.js";
import { collectOperands } from "./operands.js";
import { RECURSIVE_FORCE_DELETE } from "./recursive-force-delete.js";

function judged(command: string): { parsed: boolean; refused: boolean } {
  const segments = analyzeCompleteShellCommand({ command, cwd: "/tmp", env: {}, platform: "linux" });
  return {
    parsed: RECURSIVE_FORCE_DELETE.matches({ command, segments }),
    refused: RECURSIVE_FORCE_DELETE.matches({ command, segments: null }),
  };
}

/** The shape of the mai copy: a temporary file fetched, checked, sent on and removed. */
const MAI_TEMP_COPY = [
  "set -e",
  "TMPF=/tmp/icon.jpg",
  "ssh -o BatchMode=yes tv@host-a 'ls -la \"$HOME/icons/\"'",
  'scp -q -o BatchMode=yes "tv@host-a:icons/a.jpg" "$TMPF"',
  'file "$TMPF"; md5sum "$TMPF"',
  'scp -q -o BatchMode=yes "$TMPF" "tv@host-b:icons/b.jpg"',
  'rm -f "$TMPF"',
].join("\n");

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
  // An rm argument whose value the line pins (mai, 2026-10-30).
  MAI_TEMP_COPY,
  'T=/tmp/x.jpg; rm -f "$T"',
  "T=/tmp/x.jpg; rm $T",
  'd=build; rm -f "$d/out.txt"',
  "a=x.log && rm -f $a",
  "n=old.log; for i in 1 2; do rm -f $n; done",
  "f=old.log; tar -cf out.tar src; rm -f $f",
  "T=x.log; command -v scp >/dev/null && echo ok; rm -f $T",
  "T=x.log; printf '%s\\n' hi; rm -f \"$T\"",
  'T=/tmp/x.jpg; rm -f "$T" 2>&1',
  // The same past a launcher or a group, and literal deletes in code strings.
  'T=/tmp/x.jpg; sudo rm -f "$T"',
  'T=/tmp/x.jpg; env A=1 rm -f "$T"',
  'T=/tmp/x.jpg; { rm -f "$T"; }',
  'T=/tmp/x.jpg; xargs rm -f "$T" < list',
  "sudo rm -f /tmp/x",
  "bash -c 'rm -f /tmp/x'",
  "find . -name '*.o' -exec rm -f {} +",
  "find \"$d\" -name '*.tmp' -exec rm -f {} +",
  // Plain non-recursive `rm -f` with a glob that cannot start with `-` (T-5e1f0c7a9b24).
  "rm -f /tmp/.sk-*.md",
  'for f in runtime/assets/skills/*/SKILL.md; do grep -nE "^## [A-Za-z]{2,20}" "$f" > /tmp/.sk-a.md; done; diff <(sort /tmp/.sk-a.md) <(sort /tmp/.sk-b.md); rm -f /tmp/.sk-*.md',
  "rm -f ./tmp-*.log",
  "rm -f cpa-src-*.go",
  'W=/tmp/work; rm -f "$W"/cpa-src-*.go',
  "rm -f -- *",
  "rm -f -- *.log",
  "rm -f -- -r *",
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
  // An rm argument the line does not pin could be `-r`.
  'rm -f "$X" zz',
  'f=a.txt; rm -f "$f" "$g" zz',
  'rm -f "$1" zz',
  'rm -f "${files[@]}"',
  "rm -f ${f:-a.txt} zz",
  "T=$(mktemp); rm -f $T zz",
  "rm -f $(cat list.txt)",
  "for f in *.log; do rm -f $f zz; done",
  "rm -f * zz",
  "f=-r; rm -f $f zz",
  "f=old.log; f=-r; rm -f $f zz",
  // Real recursive deletes and flag-capable globs stay held alongside safe globs (T-5e1f0c7a9b24).
  "rm -rf /tmp/.sk-*.md",
  "rm -f /tmp/.sk-*.md -r",
  "rm -f /tmp/.sk-*.md --recursive",
  "rm -rf -- *",
  "rm -f * --",
  "rm -f -* zz",
  "rm -f -r* zz",
  "rm -f ?r zz",
  "rm -f [r-]* zz",
  "rm -f !(foo) zz",
  "rm -f !(foo)* zz",
  "rm -f @(a|-r)* zz",
  "rm -f +(-|r)* zz",
  'W=-; rm -f "$W"*.md zz',
  'W=; rm -f "$W"*.md zz',
  'rm -f "$W"/cpa-src-*.go',
  "rm -f /tmp/.sk-*.md $X",
  "rm -f -- $X",
  "shopt -s expand_aliases\nalias rm='rm -r'\nrm -f /tmp/.sk-*.md",
];

/**
 * Real recursive forced deletes (bash passes rm a recursive and a force flag)
 * where a name looks set on the line but is not pinned where rm runs: the
 * review of the first fix, 2026-10-30.
 */
const PINNING_HOLES = [
  "X=-r; rm -f 2>&1 $X zz",
  "rm -f &>/dev/null $X zz",
  'rm -f >&2 "$X" zz',
  "out=$(rm -f $X zz 2>&1)",
  "X=-r; out=$(rm -f $X zz 2>&1)",
  'out=$(rm -f "$@" 2>&1)',
  "x=`rm -f $X zz`",
  "printf '%s\\n' \"-r build\" | while read -r f; do rm -f $f; done",
  "read f < opts.txt; rm -f $f zz",
  "read f <<EOF\n-r\nEOF\nrm -f $f zz",
  "OPTS=-f; [ -d build ] && OPTS+=r; rm $OPTS build",
  "T=/tmp/x make; rm -f $T zz",
  "X=old.log rm -f $X zz",
  "cat > env.sh <<EOF\nT=/tmp/x\nEOF\nrm -f $T zz",
  "bash <<EOF\nf=old.log\nEOF\nrm -f $f zz",
  "rm -f $f zz; f=old.log",
  "f=old.log; printf -v f %s -r; rm -f $f zz",
  "f=old.log; eval f=-r; rm -f $f zz",
  "f=old.log; source env.sh; rm -f $f zz",
  "f=old.log; . ./env.sh; rm -f $f zz",
  "f=old.log; mapfile -t f < list; rm -f $f zz",
  "f=old.log; for f; do rm -f $f zz; done",
  "f=old.log; getopts ab f; rm -f $f zz",
  "f=; : ${f:=-r}; rm -f $f zz",
  "IFS=_; f=a_-r; rm -f $f zz",
  "f=old.log; for f in {a,-r}; do rm -f $f zz; done",
  "rm -f -{r,} zz",
  "x && f=old.log; rm -f $f zz",
  "f=old.log | true; rm -f $f zz",
  "false && { :; f=old.log; }; rm -f $f zz",
  "if x; then f=old.log; fi; rm -f $f zz",
  // The second review: a redirect stuck to the word, a pin in a comment, the
  // names bash sets itself, a quoted `source`, an alias.
  "F=-rf; rm $F>/dev/null build",
  'F=-rf; rm "$F">/dev/null build',
  "F=-rf; rm $F>&2 build",
  "F=-rf; rm $F<in.txt build",
  "T=-r; rm -f $T&>/dev/null zz",
  "# defaults; T=old.log\nrm -f $T zz",
  "echo start # ; T=old.log\nrm -f $T zz",
  "REPLY=old.log; while read; do rm -f $REPLY zz; done < list",
  'REPLY=old.log; read -r <<< "-r"; rm -f $REPLY zz',
  "MAPFILE=old.log; mapfile -t < list; rm -f $MAPFILE zz",
  "OPTARG=old.log; getopts r: o; rm -f $OPTARG zz",
  "PWD=old.log; cd -- -r; rm -f $PWD zz",
  'T=old.log; "source" env.sh; rm -f $T zz',
  "T=old.log; \\. ./env.sh; rm -f $T zz",
  "T=old.log; '.' env.sh; rm -f $T zz",
  "T=old.log; s'ource' env.sh; rm -f $T zz",
  "T=old.log\nshopt -s expand_aliases\nalias rm='rm -r'\nrm -f $T zz",
  // The third review: a name joined to an option, an array element's default,
  // `source` behind a built program word; and a dynamic name to an assigning
  // builtin.
  "T=old.log; read -aT < list; rm -f $T zz",
  "T=old.log; printf -vT %s -r; rm -f $T zz",
  "T=; : ${T[0]:=-r}; rm -f $T zz",
  "T=old.log; s=source; $s ./env.sh; rm -f $T zz",
  'T=old.log; s=source; "$s" ./env.sh; rm -f $T zz',
  "T=old.log; command $s ./env.sh; rm -f $T zz",
  // The fourth: an option cluster split by a quote or backslash, and `jobs -x`
  // running a built program in this shell. Since then any builtin that can
  // assign or run code pins nothing (pinned-arguments.ts).
  'T=old.log; printf -"vT" %s -r; rm -f $T zz',
  "T=old.log; printf -\\vT %s -r; rm -f $T zz",
  'T=old.log; read -"aT" < list; rm -f $T zz',
  'T=old.log; read -r"aT" < list; rm -f $T zz',
  'T=old.log; s=source; jobs -x "$s" ./env.sh; rm -f $T zz',
  // The fifth: a builtin inside a `{ ...; }` group.
  "T=old.log; { read -aT < list; }; rm -f $T zz",
  "T=old.log; { printf -vT %s -r; }; rm -f $T zz",
  "T=old.log; { builtin read -aT < list; }; rm -f $T zz",
  'T=old.log; s=source; { jobs -x "$s" ./env.sh; }; rm -f $T zz',
  "T=old.log\nshopt -s expand_aliases\n{ alias rm='rm -r'; }\nrm -f $T zz",
  // The sixth: a built program word inside a group.
  "T=old.log; s=source; { $s ./env.sh; }; rm -f $T zz",
  'T=old.log; s=source; { "$s" ./env.sh; }; rm -f $T zz',
  "T=old.log; d=.; { $d ./env.sh; }; rm -f $T zz",
  "T=old.log; s=source; { command $s ./env.sh; }; rm -f $T zz",
];

/**
 * Real recursive forced deletes the gate missed before 2026-10-30, each
 * checked in bash with rm swapped for an argument printer.
 */
const OLDER_GAPS = [
  // An rm past a launcher or a group: only a first word of rm was read.
  'sudo rm -f "$X" zz',
  "sudo -u root rm -f $X zz",
  "env A=1 rm -f $X zz",
  "exec rm -f $X zz",
  "command rm -f $X zz",
  "ls | xargs rm -f $X",
  "{ rm -f $X zz; }",
  // Code handed to a shell, which the parse keeps as one word.
  'bash -c "rm -f $X zz"',
  "bash -c 'rm -f $X zz'",
  "sudo bash -c 'rm -f \"$1\" zz' _ -r",
  "sudo bash <<EOF\n$c -rf zz\nEOF",
  // A built program run by find, or behind a redirection.
  "c=rm; find . -exec $c -rf {} +",
  "c=rm; find . -execdir $c -r -f {} \\;",
  "c=rm; find . -name x -exec sudo $c -rf {} +",
  "c=rm; f=-rf; 2>/dev/null $c $f zz",
  'read c <<< "$1"; f=-; f+=rf; $c $f zz',
  // The loose reading of a refused line: assignments in another shell, an rm
  // inside `$(...)`, `$'...'` quoting.
  "f=x & rm -f $f zz",
  "(f=x); rm -f $f zz",
  "echo $(rm -f $X zz)",
  "X=-r; $'rm' -f $X zz",
  "rm -f $'-r' zz",
  'rm -f $"-r" zz',
  // Names set where the earlier reviews' rules did not look.
  "T=; : ${T[a[0]]:=-r}; rm -f $T zz",
  "T=; ref=-T; r=${ref#-}; : ${!r:=-r}; rm -f $T zz",
  "T=old.log; function g { read -aT < list; }; g; rm -f $T zz",
  "T=old.log; o=-vT; printf $o %s -r; rm -f $T zz",
  "T=old.log; 2>/dev/null read -aT < list; rm -f $T zz",
  "T=old.log; <list read -aT; rm -f $T zz",
  "shopt -s expand_aliases\nalias rm='rm -r'\nrm -f old.log zz",
];

/**
 * Lines that only carry the text of a delete as data (T-8048b4f2041e, 20 to
 * 23 Nov 2026): a grep pattern, and a here-document fed to an interpreter
 * that only writes text. Each was refused as a recursive forced delete.
 */
const DATA_ONLY = [
  // Bram, 23 Nov: a read-only grep whose pattern holds the text.
  'grep -rn "rm -rf" runtime/src | head',
  "grep -rn 'rm -rf' runtime/src | head -20",
  // Daedalus, 23 Nov: a grep for delete calls in a deploy script.
  'grep -nE "rm -rf|rm -f|unlink" scripts/deploy/deploy-remote.sh',
  "sudo grep -n --regexp='rm -rf /' /etc/cron.d/backup",
  "rg -n 'rm -rf [a-z]' scripts",
  // mc, 23 Nov: a python here-document that appends text naming `rm -f "$f"`.
  [
    "python3 - <<'PY'",
    'p = "notes.md"',
    'with open(p, "a") as fh:',
    "    fh.write('Clean up with: for f in /tmp/x.*; do rm -f \"$f\"; done\\n')",
    "PY",
  ].join("\n"),
  // T-8048b4f2041e, 20 Nov: a python here-document writing JSON whose data holds "rm -rf".
  [
    "python3 - <<'PY'",
    "import json",
    'steps = {"clean": "rm -rf build", "make": "make all"}',
    'json.dump(steps, open("plan.json", "w"), indent=2)',
    "PY",
  ].join("\n"),
  ["python3 <<'PY'", "with open('notes.md', 'a') as fh: fh.write('rm -rf build is done by make clean\\n')", "PY"].join(
    "\n",
  ),
  // T-5e1f0c7a9b24 (2), 1 Dec 2026: cat > file <<'EOF' quoting rm -f / rm -rf as prose, alone or with git add/commit/push.
  ["cat > notes.md <<'EOF'", "Quotes rm -f /tmp/.sk-*.md and rm -rf as prose.", "EOF"].join("\n"),
  [
    "cat > arc-000000000000/tasks/T-5e1f0c7a9b24.md <<'EOF'",
    "# Arc bug: exec holds rm -f or a quoted mention of rm -rf",
    "Expected: rm -rf in any spelling stays held; rm -f /tmp/.sk-*.md passes.",
    "EOF",
    'git add arc-000000000000/tasks/T-5e1f0c7a9b24.md && git commit -m "File exec rm-f bug" && git push',
  ].join("\n"),
  [
    "cd /home/operator/repos/arc-arc && cat > arc-000000000000/tasks/T-5e1f0c7a9b24.md <<'EOF'",
    "Doc mentions shopt -s expand_aliases; alias rm='rm -r'; rm -f old.log and rm -rf build",
    "EOF",
    'git add arc-000000000000/tasks/T-5e1f0c7a9b24.md && git commit -m "Update task" && git push',
  ].join("\n"),
  [
    "tee notes.md <<'EOF'",
    "Prose naming rm -rf build",
    "EOF",
    'git -C /home/operator/repos/arc-arc add notes.md && git -C /home/operator/repos/arc-arc commit -m "Add note" && git -C /home/operator/repos/arc-arc push',
  ].join("\n"),
];

/**
 * Bodies that only carry the text but are not read as data, on purpose (the
 * review of #180, 23 Nov): a python body that reads a file or does anything
 * beyond binding and writing literals, and every language but python. A
 * missed clear is safe; a missed hold is not.
 */
const DATA_STILL_HELD = [
  [
    "node - <<'JS'",
    "const fs = require('fs');",
    "fs.writeFileSync('a.json', JSON.stringify({ cmd: 'rm -rf dist' }));",
    "JS",
  ].join("\n"),
  // A comparison over a runbook's text (main, 23 Nov): it reads a file.
  ["python3 <<'PY'", 'a = "rm -rf /tmp/build\\nmake"', 'print(a == open("runbook.txt").read())', "PY"].join("\n"),
];

/**
 * The same text where it does run: handed to a shell, piped to one, or run by
 * the interpreter. These must stay recursive forced deletes.
 */
const DATA_THAT_RUNS = [
  "python3 - <<'PY'\nimport os\nos.system(\"rm -rf build\")\nPY",
  "python3 - <<'PY'\nimport subprocess\nsubprocess.run(\"rm -rf build\", shell=True)\nPY",
  "python3 - <<'PY'\nimport os\ngetattr(os, 'sys' + 'tem')('rm -rf build')\nPY",
  "python3 - <<'PY' | sh\nprint('rm -rf build')\nPY",
  "python3 - <<'PY' > run.sh && bash run.sh\nprint('rm -rf build')\nPY",
  "python3 - <<PY\nprint('$(rm -rf build)')\nPY",
  "perl <<'PL'\n`rm -rf build`;\nPL",
  "node <<'JS'\nrequire('child_process').execSync('rm -rf dist');\nJS",
  "lua <<'L'\nos['exe' .. 'cute']('rm -rf build')\nL",
  "php <<'P'\n<?php $f = 'sys' . 'tem'; $f('rm -rf build');\nP",
  'bash -c "rm -rf $X"',
  'grep -rn "rm -rf" src; rm -rf build',
  'grep "rm -rf $(rm -rf build)" notes.txt',
  'grep -c "x" <<< "$(rm -rf build)"',
  'grep "rm -rf build" notes.txt | sh',
  "grep() { eval \"$1\"; }; grep 'rm -rf build'",
  "alias grep=eval; grep 'rm -rf build'",
  "echo 'rm -rf build' | sh",
  "bash -c 'grep -n \"x\" f; rm -rf build'",
  // The interpreter reads the body as input to code that runs it.
  "python3 -c \"import os, sys; os.system(sys.stdin.read())\" <<'PY'\nrm -rf build\nPY",
  "python3 run_stdin.py <<'PY'\nrm -rf build\nPY",
  "node -e \"require('child_process').execSync(require('fs').readFileSync(0, 'utf8'))\" <<'JS'\nrm -rf dist\nJS",
  // The line writes the text to a script, or hands it on to a program that runs it.
  "python3 - <<'PY' > run.sh && chmod +x run.sh && ./run.sh\nprint('rm -rf build')\nPY",
  "grep -h 'rm -rf build' notes > run.sh; ./run.sh",
  "grep 'rm -rf build' notes | awk '{ system($0) }'",
  "grep 'rm -rf build' notes | sed -n 'e'",
  "grep 'rm -rf build' notes > Makefile; make",
  "grep 'rm -rf build' notes | sort --compress-program=sh",
  // A call by a built name the body check once missed.
  "ruby <<'R'\n1.public_send('sys' + 'tem', 'rm -rf build')\nR",
  "python3 - <<'PY'\nimport os\nf = vars(os)['sys' + 'tem']\nf('rm -rf build')\nPY",
  "lua <<'L'\nlocal f = os['exe' .. 'cute']\nf('rm -rf build')\nL",
  "php <<'P'\n<?php array_map('sys'.'tem', array('rm -rf build'));\nP",
  'osascript <<\'A\'\ntell application "Terminal" to do script "rm -rf build"\nA',
  // A launcher that runs its words or its input (the self-review of 23 Nov).
  "python3 - <<'PY' > out.txt; xargs env < out.txt\nprint('rm -rf build')\nPY",
  "watch -n1 grep -h 'x; rm -rf build' notes",
  "env -S 'sh -s' python3 - <<'PY'\nrm -rf build\nPY",
  "grep -h 'rm -rf build' notes | env -S 'sh -s' cat",
  "grep -h 'rm -rf build' notes | sort -S 1K --compress-prog=sh",
  "printf -v PATH %s ./bin; grep 'rm -rf build' f",
  // Where the lexer and bash once read the line differently.
  "python3 - <<$'PY'\nprint(1)\nPY\nrm -rf build",
  "python3 - <<'P\\Y'\nprint(1)\nP\\Y\nrm -rf build <(:)\nPY",
  "grep -h 'rm -rf build' notes \\>| sh",
  "grep -h 'rm -rf build' notes $'\\'' | sh #'",
  "python3 - <<'PY'\r\nprint(1)\r\nPY\r\nrm -rf build <(:)\r\n",
  // Standard-library routes to a command that the old body check, a list of
  // ways to run one, did not name (the review of #180, 23 Nov).
  "python3 - <<'PY'\nimport code\ncode.InteractiveInterpreter().runsource(\"import os; os.sy\" \"stem('rm -rf build')\")\nPY",
  "python3 - <<'PY'\nimport pdb\npdb.run(\"import os; os.sy\" \"stem('rm -rf build')\")\nPY",
  // bash joins `P\` and `Y` into the delimiter of an unquoted body, so the
  // last two lines run (checked in bash with rm swapped for a printer).
  "python3 - <<PY\nprint('x')\nP\\\nY\nrm -rf build\nPY",
  // T-5e1f0c7a9b24 (2) adversarial holds: heredoc body containing rm -rf followed
  // by bash, sh, eval, a pipe, unquoted expansion, non-data targets, glued delimiters,
  // or git hooks/config/transport overrides (including all P1 cases from review #836).
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\nbash notes.md",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\nsh notes.md",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\neval \"$(cat notes.md)\"",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\neval 'rm -rf build'",
  "cat <<'EOF' | sh\nrm -rf build\nEOF",
  "cat <<'EOF' | bash\nrm -rf build\nEOF",
  "cat > notes.md <<EOF\n$(rm -rf build)\nEOF",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit add notes.md && bash notes.md",
  // P1-1: non-data targets and file-writing commands alongside git.
  'cat > scripts/secret-scan.mjs <<\'EOF\'\nimport { execSync } from "node:child_process";\nexecSync("rm -rf victim");\nEOF\ngit add -A && git commit -m x',
  "cat > scripts/pre-commit/run-node-tool.sh <<'EOF'\nrm -rf victim\nEOF\ngit commit -am x",
  "cd /home/u/repo && cat > scripts/secret-scan.mjs <<'EOF'\nexecSync(\"rm -rf victim\");\nEOF\ngit commit -am x && git push",
  "cat > notes.md <<'EOF'\nrm -rf victim\nEOF\nsort -o scripts/secret-scan.mjs notes.md && git commit -am x",
  "cat > notes.md <<'EOF'\nrm -rf victim\nEOF\nuniq notes.md scripts/secret-scan.mjs && git commit -am x",
  "cat > .githooks/reference-transaction <<'EOF'\nrm -rf victim\nEOF\ngit commit -m x",
  "cat > /srv/r.git/hooks/post-receive <<'EOF'\nrm -rf victim\nEOF\ngit push /srv/r.git HEAD",
  "cat > scripts/git-hooks/pre-commit <<'EOF'\n#!/bin/sh\nrm -rf victim\nEOF",
  "cat >> ~/.bashrc <<'EOF'\nrm -rf victim\nEOF",
  // P1-2: redirect glued to heredoc delimiter (`<<'EOF'>n.md`).
  "cat <<'EOF'>n.md\nx\nEOF\nrm -rf build\nEOF>n.md",
  "cat <<'EOF'>n.md &\nx\nEOF\nrm -rf build\nEOF>n.md",
  "(\ncat <<'EOF'>n.md\nx\nEOF\nrm -rf build\nEOF>n.md\n)",
  "f=-r; cat <<'EOF'>n.md &\nx\nEOF\nrm -f $f build\nEOF>n.md",
  "(\ncat <<'EOF'>n.md\nx\nEOF\nrm -r -f build\nEOF>n.md\n)",
  // Git config/hook/transport overrides even when writing an allowed .md file.
  "cat > .git/hooks/notes.md <<'EOF'\nrm -rf build\nEOF\ngit commit -m x",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit -c core.hooksPath=. commit -m x",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit commit",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit push --receive-pack='sh notes.md'",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit push \"ext::sh -c 'sh notes.md'\"",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit push ext::./notes.md",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\necho '#!/bin/sh; sh notes.md' > .git/hooks/pre-commit && git commit -m x",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\nprintf -v GIT_EDITOR %s 'sh notes.md' && git commit -m x",
  "cat > notes.md <<'EOF'\nprose\nEOF\ngit add notes.md && rm -rf build",
  "cat > notes.md <<'EOF'\nrm -rf build",
];

/**
 * The two shapes the operator decided on 2026-10-30 stay asked about
 * (engram/inbox/2026-10-30-exec-confirm-rm-f-pinned-variable.md): a value from
 * outside the line, and one from a command substitution. Ops' plain
 * `rm -f "$f"` on a temp file (20 Nov) is held for the same reason when the
 * line does not pin `$f`.
 */
const DECIDED_TO_ASK = [
  'rm -f "$HOME/x"',
  'T=$(mktemp); rm -f "$T"',
  'f=$(mktemp); printf ok > "$f"; rm -f "$f"',
  'rm -f "$f"',
  // Ops' line of 20 Nov 2026 (11:14 Malta), its path made generic: the
  // `T=$(mktemp); rm -f "$T"` shape, so it stays asked about.
  "R=/srv/runners; f=$(mktemp); { echo 'runner=$1'; echo 'case \"$runner\" in'; sed -n 38,39p $R/run-on.sh; echo 'esac'; echo 'echo \"dry pick $runner: $cands\"'; } > $f; bash $f full; bash $f light; rm -f $f",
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

  it.each(PINNING_HOLES)("flags %j: the line does not pin the argument where rm runs", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it.each(OLDER_GAPS)("flags %j, which it once missed", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it.each(DATA_ONLY)("does not flag %j, which only carries the text of a delete", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each(DATA_STILL_HELD)("still flags %j, which is not read as data", (command) => {
    expect(judged(command).refused).toBe(true);
  });

  it.each(DATA_THAT_RUNS)("flags %j, where the text runs", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it.each(DECIDED_TO_ASK)("still flags %j (operator decisions, 2026-10-30)", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });
});

describe("what a recursive forced delete acts on", () => {
  function operandsOf(command: string) {
    const segments = analyzeCompleteShellCommand({ command, cwd: "/w", env: {}, platform: "linux" });
    return collectOperands(RECURSIVE_FORCE_DELETE, { command, segments }, { cwd: "/w", env: {}, platform: "linux" });
  }

  it("takes no `$` argument of another program for a program that may be rm (mai, 2026-10-30)", () => {
    const scan = operandsOf(
      'T=$(mktemp -d)\nscp -q "host-a:a.jpg" "$T/a.jpg"\nfile "$T/a.jpg"; md5sum "$T/a.jpg"\nscp -q "$T/a.jpg" "host-b:b.jpg"\nrm -rf "$T"',
    );
    expect(scan.refs.map((ref) => ref.word)).toEqual(['"$T"']);
    expect(scan.unresolved).toEqual([]);
  });

  it.each([
    ["c=rm; $c -rf zz", ["zz"]],
    ["c=rm; sudo $c -rf zz", ["zz"]],
    ["c=rm; find . -exec $c -rf {} +", []],
    // The segment's raw words keep the `{` that opens the group.
    ["rm -rf build; c=rm; { $c -rf other; }", ["build", "other"]],
  ])("still reads %j as a program that may be rm", (command, operands) => {
    const scan = operandsOf(command);
    expect(scan.refs.map((ref) => ref.word)).toEqual(operands);
    expect(scan.unresolved.map((entry) => entry.reason)).toContain(
      "the program is built when the line runs, so it may be rm",
    );
  });
});
