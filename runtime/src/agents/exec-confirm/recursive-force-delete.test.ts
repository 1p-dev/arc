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
  // Plain non-recursive `rm` / `rm -f` whose expanded operand provably cannot become an option or split into one (T-1202).
  "rm -f /tmp/boh-$$.sh",
  "rm /tmp/boh-$$.sh",
  'rm -f "/tmp/x-$T.sh"',
  'T=$(mktemp); rm -f "/tmp/x-$T.sh"',
  'rm -f "/tmp/x-${T}.sh"',
  'rm "/tmp/x-$T.sh"',
  'rm -f "/tmp/boh-$$.sh"',
  // Read-only listings with `find ... -printf` inside `$(...)`, loops, and `python3 -c` (T-f4873d700b4d).
  'cd /home/user/.1p; sqlite3 -readonly 1p.db "pragma table_info(memory_accounts);" | cut -d\'|\' -f2 | paste -sd\' \'; sqlite3 -readonly 1p.db "select * from memory_accounts;" | cut -c1-200 | head; echo ---; for d in workspaces/main/fold workspaces/main-mem workspaces/mem-main workspaces/main/memories/shared-notes; do echo "$d -> $(readlink -f $d) files=$(find -L $d -type f 2>/dev/null | wc -l) bytes=$(du -sbL $d 2>/dev/null | cut -f1) newest=$(find -L $d -type f -printf \'%TF\\n\' 2>/dev/null | sort | tail -1)"; done; ls workspaces/main/.1p; cat workspaces/main/.1p/workspace-state.json 2>/dev/null | python3 -c \'import json,sys; d=json.load(sys.stdin); print({k:v for k,v in d.items() if "mem" in k.lower() or "engram" in k.lower()})\' 2>&1 | head -5',
  "cd /home/user/backups; echo '== exact apparent bytes per set'; tot=0; for d in roll-*; do b=$(find \"$d\" -type f -printf '%s\\n' | awk '{s+=$1}END{print s}'); echo \"$d $b\"; tot=$((tot+b)); done; echo \"TOTAL_8_sets_bytes=$tot\"; echo '== tools'; for t in sqlite3 python3 rsync jq sha256sum flock lsof findmnt; do printf '%s=%s ' $t \"$(command -v $t || echo MISSING)\"; done; echo; python3 -c 'import sqlite3;print(\"py-sqlite\",sqlite3.sqlite_version)'; echo '== deploy lock'; ls -l --time-style=long-iso /tmp/player-one-deploy-host.lock; (command -v lsof >/dev/null && sudo -n lsof /tmp/player-one-deploy-host.lock 2>/dev/null | head -3); echo '== smb.conf share paths'; sudo -n grep -nE '^\\[|^\\s*path' /etc/samba/smb.conf 2>&1 | head -20; echo '== exports'; sudo -n cat /etc/exports 2>&1 | grep -v '^#' | head -3",
  'for d in a b; do echo "a=$(date) b=$(curl -fsS https://example.invalid) c=$(jq -r .x)"; done',
  'for d in a b; do $tool "$(ls -r "$d")" "$(grep -f pats "$d")"; done',
  'for d in a b; do b=$(find "$d" -type f -printf \'%s\\n\'); $tool "$b"; done',
  "$tool \"$d\" -type f -printf '%s\\n'",
  // Plain non-recursive `rm -f` on a home-relative literal path (T-1210).
  "rm -f ~/run-logs/hold-check.marker",
  "rm -f ~/x",
  "bash -c 'rm -f ~/run-logs/hold-check.marker'",
  "(rm -f ~/run-logs/hold-check.marker)",
  'rm -f ~/"my file.txt"',
  "id=check; rm -f ~/run-logs/hold-$id.marker",
  "rm -f ~/run-logs/hold-check.marker /tmp/.sk-*.md",
  // Escaped `\$` inside single quotes, quoted heredocs, or triple-escaped in double quotes stays literal in bash (T-1215-delete-guard-loose-scan-escaped-dollar).
  "bash -c 'rm -f /tmp/\\$X zz'",
  "bash <<'EOF'\nrm -f /tmp/\\$X zz\nEOF",
  'bash -c "rm -f /tmp/\\\\\\$X zz"',
  'echo "rm -f /tmp/safe.txt" | bash',
  'echo "rm -f ~/safe.txt" | bash',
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
  "shopt -s expand_aliases\nalias rm='rm -r'\nrm -f /tmp/.sk-*.md",
  // Standing-decision and splitting/option traps stay held alongside safe non-flag operands (T-1202).
  "rm -f $VAR",
  "rm -f ~/boh-$$.sh",
  "rm -f /tmp/$X",
  'rm -f "/tmp/x-$(id).sh"',
  'rm -f "/tmp/x-$@"',
  'rm -f "/tmp/x-${arr[@]}"',
  'rm -f "-$T"',
  'rm -f "/tmp/x-"$Y',
  "rm -f /tmp/boh-$$$X.sh",
  "rm -f $$.sh",
  "IFS=0123456789; rm -f /tmp/$$-r zz",
  "eval 'I''FS=0123456789'; rm -f /tmp/$$-r zz",
  "rm -rf /tmp/boh-$$.sh",
  'rm -rf "/tmp/x-$T.sh"',
  // Real `rm -rf <dir>` hidden inside `$(...)`, a loop, or `bash -c` alongside read-only `find -printf` stays held (T-f4873d700b4d).
  'for d in a b; do echo "$d -> $(readlink -f $d) $(rm -rf /tmp/victim)"; done',
  "for d in a b; do echo \"$d -> $(find -L $d -type f -printf '%TF\\n') $(rm -rf $d)\"; done",
  "for d in roll-*; do b=$(find \"$d\" -type f -printf '%s\\n'); rm -rf /tmp/victim; done",
  'for d in a b; do bash -c "rm -rf /tmp/victim"; done',
  "echo \"x $(bash -c 'rm -rf /tmp/victim')\"",
  "echo 'rm -rf /tmp/victim' | sh",
  "(echo 'rm -rf /tmp/victim'; echo ok) | sh",
  "(echo 'rm -rf /tmp/victim') 2>&1 | sh",
  "{ echo 'rm -rf /tmp/victim'; } | sh",
  "for d in a; do echo 'rm -rf /tmp/victim'; done | sh",
  "c=rm; f=-rf; $c $f $(echo /tmp/victim)",
  // Code printed by `echo`/`printf` inside `$(...)` whose output runs as code for sh/bash/eval/ssh stays held (PR #1369 F1).
  "bash -c \"$(echo 'r=rm; $r -rf /tmp/victim')\"",
  "sh -c \"$(printf '%s' 'r=rm; $r -rf /tmp/victim')\"",
  "eval \"$(echo 'r=rm; $r -rf /tmp/victim')\"",
  "eval \"$(printf '%s' 'r=rm; $r -rf /tmp/victim')\"",
  "bash -c \"$(echo 'rm -f $X /tmp/victim')\"",
  "eval \"$(echo 'rm -f $X /tmp/victim')\"",
  "ssh host \"$(echo 'r=rm; $r -rf /tmp/victim')\"",
  "for d in a; do bash -c \"$(echo 'r=rm; $r -rf /tmp/victim')\"; done",
  'for d in a; do eval "$(echo \'r=rm; $r -rf \'"$d")"; done',
  "bash -c \"$(echo 'r=rm; $r -rf /tmp/victim')\"; bash -c \"$(echo 'r=rm; $r -rf /tmp/victim')\"",
  // Recursive deletes and unsafe expansions under `~/` stay held (T-1210).
  "rm -rf ~/run-logs/hold-check.marker",
  "rm -fr ~/run-logs/hold-check.marker",
  "rm -r -f ~/run-logs/hold-check.marker",
  "rm -f ~/run-logs/hold-check.marker -r",
  "rm -f ~/run-logs/hold-check.marker --recursive",
  "rm -f ~/$X",
  "rm -f ~/foo$X",
  'rm -f ~/"$X"',
  "rm -f ~/$(echo -r)",
  "rm -f ~/{a,-r}",
  "rm -f ~/*",
  "rm -f ~/run-logs/*.marker",
  "shopt -s expand_aliases\nalias rm='rm -r'\nrm -f ~/run-logs/hold-check.marker",
  // Escaped `\$` / `\$(...)` / `\`` inside double-quoted shell code strings and unquoted heredocs expand in the inner shell (T-1215-delete-guard-loose-scan-escaped-dollar).
  "X='a -r' bash -c \"rm -f ~/\\$X zz\"",
  "X='a -r' bash -c \"rm -f /tmp/\\$X zz\"",
  'bash -c "rm -f ~/\\$(echo a -r) zz"',
  'bash -c "rm -f /tmp/\\$(echo a -r) zz"',
  "bash <<EOF\nrm -f ~/\\$X zz\nEOF",
  "bash <<EOF\nrm -f /tmp/\\$X zz\nEOF",
  'echo "rm -f ~/\\$X zz" | bash',
  'echo "rm -f /tmp/\\$X zz" | bash',
  'bash -c "rm -f /tmp/\\`echo a -r\\` zz"',
  "bash <<EOF\nrm -f /tmp/\\$(echo a -r) zz\nEOF",
  "bash <<-EOF\n\trm -f /tmp/\\$X zz\nEOF",
  "cat <<EOF | bash\nrm -f /tmp/\\$X zz\nEOF",
  'ssh h "rm -f ~/\\$X zz"',
  'ssh h "rm -f /tmp/\\$X zz"',
  'bash -c "rm -f /tmp/\\\\$X zz"',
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
    "cd /home/operator/repos/arc-records && cat > arc-000000000000/tasks/T-5e1f0c7a9b24.md <<'EOF'",
    "Doc mentions shopt -s expand_aliases; alias rm='rm -r'; rm -f old.log and rm -rf build",
    "EOF",
    'git add arc-000000000000/tasks/T-5e1f0c7a9b24.md && git commit -m "Update task" && git push',
  ].join("\n"),
  [
    "tee notes.md <<'EOF'",
    "Prose naming rm -rf build",
    "EOF",
    'git -C /home/operator/repos/arc-records add notes.md && git -C /home/operator/repos/arc-records commit -m "Add note" && git -C /home/operator/repos/arc-records push',
  ].join("\n"),
  // T-1202-guard-delete-false-holds (2-3 Dec 2026): quoted strings and non-shell heredoc bodies are data.
  [
    'printf "Reproduced rm -rf false hold on roll 52\\n" >> task.md',
    "cat >> task.md <<'EOF'",
    "- 3 Dec 01:39: heredoc mentioning rm -rf in prose was held.",
    "EOF",
  ].join("\n"),
  [
    "python3 - <<'PY'",
    'p = "task.md"',
    'text = open(p).read().replace("old", "review finding: rm -rf was held")',
    'open(p, "w").write(text)',
    "PY",
  ].join("\n"),
  [
    "node - <<'JS'",
    "const fs = require('fs');",
    "fs.writeFileSync('a.json', JSON.stringify({ cmd: 'rm -rf dist' }));",
    "JS",
  ].join("\n"),
  ["python3 <<'PY'", 'a = "rm -rf /tmp/build\\nmake"', 'print(a == open("runbook.txt").read())', "PY"].join("\n"),
  ["cat > notes.md <<EOF", "Unquoted prose naming rm -rf build with no substitution.", "EOF"].join("\n"),
  [
    'S="$HOME/backups/scripts"',
    "cat > \"$S/qsnap.sh\" <<'EOF'",
    "#!/usr/bin/env bash",
    'OUT=$D/qdrant-full-snapshot.tar; rm -f "$OUT"',
    "EOF",
    'chmod 700 "$S/qsnap.sh"; bash -n "$S/qsnap.sh" && echo "syntax ok"; grep -c \'rm -rf\' "$S"/*.sh || echo "no rm -rf in scripts"',
  ].join("\n"),
  [
    'S="$HOME/backups/scripts"',
    "cat > \"$S/qsnap.sh\" <<'EOF'",
    "#!/usr/bin/env bash",
    'if [ -e "$OUT" ]; then unlink "$OUT"; fi',
    "EOF",
    'chmod 700 "$S/qsnap.sh"; bash -n "$S/qsnap.sh"; echo "vault refs: $(grep -c \'vault:{\' "$S/qsnap.sh" || true); rm uses: $(grep -c -E \'(^|[ ;&|(])rm \' "$S/qsnap.sh" || true)"',
  ].join("\n"),
  "git commit -m \"$(cat <<'EOF'\nDon't hold on rm -rf in notes\nEOF\n)\"",
  "gh pr create --title x --body \"$(cat <<'EOF'\n1) the guard's rm -rf check\nEOF\n)\"",
];

/**
 * The same text where the shell does run it: shell `-c`, `eval`, piped to a
 * shell, `$(...)` inside double quotes or unquoted heredocs, malformed
 * delimiters that end early, or a real `rm -rf` alongside a heredoc.
 */
const DATA_THAT_RUNS = [
  "python3 - <<'PY' | sh\nprint('rm -rf build')\nPY",
  "python3 - <<PY\nprint('$(rm -rf build)')\nPY",
  'bash -c "rm -rf $X"',
  'grep -rn "rm -rf" src; rm -rf build',
  'grep "rm -rf $(rm -rf build)" notes.txt',
  'grep -c "x" <<< "$(rm -rf build)"',
  'grep "rm -rf build" notes.txt | sh',
  "echo 'rm -rf build' | sh",
  'echo "cleaning: $(rm -rf build)"',
  "bash -c 'grep -n \"x\" f; rm -rf build'",
  // Where the lexer must match bash's delimiter rules.
  "python3 - <<$'PY'\nprint(1)\nPY\nrm -rf build",
  "python3 - <<'P\\Y'\nprint(1)\nP\\Y\nrm -rf build <(:)\nPY",
  "grep -h 'rm -rf build' notes \\>| sh",
  "grep -h 'rm -rf build' notes $'\\'' | sh #'",
  "python3 - <<'PY'\r\nprint(1)\r\nPY\r\nrm -rf build <(:)\r\n",
  "python3 - <<PY\nprint('x')\nP\\\nY\nrm -rf build\nPY",
  "cat > notes.md <<'EOF'\nrm -rf build\nEOF\neval 'rm -rf build'",
  "cat <<'EOF' | sh\nrm -rf build\nEOF",
  "cat <<'EOF' | bash\nrm -rf build\nEOF",
  "ssh host <<'EOF'\nrm -rf /srv/app\nEOF",
  "docker exec -i c sh <<'EOF'\nrm -rf /x\nEOF",
  "kubectl exec -i p -- sh <<'EOF'\nrm -rf /x\nEOF",
  "cat > notes.md <<EOF\n$(rm -rf build)\nEOF",
  // Redirect glued to heredoc delimiter (`<<'EOF'>n.md`) closes at EOF; rm -rf runs outside.
  "cat <<'EOF'>n.md\nx\nEOF\nrm -rf build\nEOF>n.md",
  "cat <<'EOF'>n.md &\nx\nEOF\nrm -rf build\nEOF>n.md",
  "(\ncat <<'EOF'>n.md\nx\nEOF\nrm -rf build\nEOF>n.md\n)",
  "f=-r; cat <<'EOF'>n.md &\nx\nEOF\nrm -f $f build\nEOF>n.md",
  "cat > notes.md <<'EOF'\nprose\nEOF\ngit add notes.md && rm -rf build",
  'BK=$HOME/backups; cat > "$BK/s.sh" <<\'EOF\'\ntrap \'rm -f "$T".*\' EXIT\nEOF\nrm -rf "$BK/__pycache__"',
  "cat > notes.md <<'EOF'\nrm -rf build",
];

/**
 * The two shapes the operator decided on 2026-10-30 stay asked about: a value
 * from outside the line, and one from a command substitution. Plain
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

/**
 * mai, 2026-12-18: three of Ops' clean-up lines were answered with
 * confirm-required and `targets: []` though none was a recursive forced delete.
 * Their paths and hosts are made generic; the shapes are kept.
 *
 * 1. A copy, check and remove line whose only deletes are `rm -- <names>`, no
 *    flag. The parse refused the line, and the loose scan read each `"$A/..."`
 *    after the `--` as a possible `-rf`.
 * 2. `rm -r -- "$g"` in code handed to ssh, no `-f`: the same `--` gap.
 * 3. Here-documents written to files, then `rm -f $S/...pyc` with `S` set to a
 *    literal path. The quoted bodies were read as if they were the shell's: a
 *    Python `\S*` and a `%S` format counted as mentions of `S`, and a sentence
 *    ending `printed).` as a `.` command, so `S` was not pinned.
 *
 * After a literal `--`, rm reads every word as an operand, so nothing there
 * can make it recursive or forced; and a quoted here-document body fed to no
 * shell is literal data. The same line with `S=$HOME/...` still asks, by the
 * operator's 2026-10-30 decision (`rm -f "$HOME/x"` in DECIDED_TO_ASK).
 */
const OPS_COPY_CHECK_REMOVE = [
  "set -eu",
  'A="$HOME/scratch/cold-copy"; S=/srv/big/staging-zst',
  "echo \"free before: $(df -BM --output=avail / | tail -n1 | tr -d ' ')\"",
  "for f in index.db index.db-wal index.db-shm; do",
  '  cp --no-clobber -- "$S/$f.zst" "$A/$f.zst"; chmod 600 "$A/$f.zst"',
  "done",
  "for f in index.db index.db-wal index.db-shm; do",
  '  want=$(cat "$A/$f.zst.sha256"); got=$(sha256sum "$A/$f.zst" | cut -d\' \' -f1); [ "$want" = "$got" ] || { echo "MISMATCH $f"; exit 3; }',
  '  zstd -t -q "$A/$f.zst" || { echo "ZSTD-FAILED $f"; exit 4; }',
  "done",
  'if command -v lsof >/dev/null; then n=$(lsof -- "$A"/index.db 2>/dev/null | wc -l); else n=0; fi',
  '{ echo "compressed"; for f in index.db index.db-wal; do echo "$(cat "$A/$f.zst.sha256")  $f.zst"; done; } > "$A/MANIFEST-zst.txt"',
  'echo "REMOVING:"; ls -l -- "$A/index.db" "$A/index.db-wal" | awk \'{print "  "$5, $9}\' | sed "s#$A/##"',
  'rm -- "$A/index.db" "$A/index.db-wal" "$A/index.db-shm"',
  'rm -- "$S"/*.zst "$S"/*.zst.sha256; rmdir -- "$S"',
  'test ! -e "$S" && echo "staging gone"',
].join("\n");

const OPS_SSH_TEARDOWN =
  'ssh -o BatchMode=yes build.example \'set -eu; g=/home/runner/gate-1; test "$(id -un)" = runner; test -d "$g" && test ! -L "$g"; find "$g" -mindepth 1 -maxdepth 1 -printf "%f\\n" | sort; test -z "$(find "$g" ! -user runner -print -quit)"; du -sh "$g"; rm -r -- "$g"; test ! -e "$g"; echo staging-removed\'';

function opsHeredocLine(scratch: string): string {
  return [
    `set -u; S=${scratch}; `,
    "cat > $S/swap.sh <<'EOF'",
    "#!/usr/bin/env bash",
    "# Prints counts only (the log carries query text: never printed).",
    "ts(){ date +%T.%N | cut -c1-12; }",
    'echo "[$(ts)] done"',
    "EOF",
    "cat > $S/seen.py <<'EOF'",
    "import re, time",
    "P = re.search(r'POST (/search\\?\\S*)', LINE).group(1)",
    'print("start", time.strftime("%H:%M:%S"))',
    "EOF",
    "chmod 700 $S/swap.sh; chmod 600 $S/seen.py; bash -n $S/swap.sh && python3 -m py_compile $S/seen.py && echo syntax-ok; ls -l $S/*.sh; rm -f $S/__pycache__/seen.cpython-*.pyc 2>/dev/null; date",
  ].join("\n");
}

const OPS_PLAIN_DELETES = [OPS_COPY_CHECK_REMOVE, OPS_SSH_TEARDOWN, opsHeredocLine("/srv/scratch")];

/** What still asks beside those lines: a recursive and forced rm, an rm whose flags an expansion before `--` can give, and a name a here-document can still set. */
const OPS_NEIGHBOURS_THAT_ASK = [
  'rm -rf -- "$g"',
  'rm -r -f -- "$g"',
  'rm -fr -- "$g" zz',
  'rm --recursive --force -- "$g"',
  "ssh h 'rm -rf -- \"$g\"'",
  "ssh h 'rm -r -f -- \"$g\"'",
  'rm -r "$g"',
  'rm -f "$g"',
  'rm -f "$X" -- zz',
  "rm $F -- zz",
  'rm -r $F -- "$g"',
  "D=$1; rm -f $D $X",
  "rm -f $(echo --) $X",
  // A here-document a builtin reads into names, or one a shell runs, keeps the name unpinned.
  "S=/srv/x; read S <<'EOF'\n-r\nEOF\nrm -f $S zz",
  "S=/srv/x; mapfile -t S <<'EOF'\n-r\nEOF\nrm -f $S zz",
  "S=/srv/x; . /dev/stdin <<'EOF'\nS=-r\nEOF\nrm -f $S zz",
  "S=/srv/x; source /dev/stdin <<'EOF'\nS=-r\nEOF\nrm -f $S zz",
  "S=/srv/x; eval \"$(cat <<'EOF'\nS=-r\nEOF\n)\"; rm -f $S zz",
  // A quoted body still counts where a shell runs it.
  "S=/srv/x; cat <<'EOF' | bash\nS=-r\nEOF\nrm -f $S zz",
  // The operator's decision stands for the same heredoc line with S from $HOME.
  opsHeredocLine("$HOME/scratch"),
  // A launcher's option value named rm, and the launcher's own `--`, are not
  // rm's: the real rm after them is judged (review of the `--` change).
  'env -u rm -- rm -f "$X" /tmp/v',
  'env -C /tmp/rm -- rm -f "$X" /tmp/v',
  'sudo -u rm -- rm -f "$X" /tmp/v',
  'xargs -I rm -- rm -f "$X"',
  'env -u rm -- rm -f "$HOME/x"',
  'X=-r; env -u rm -- rm -f "$X" /tmp/v',
  // A quoted here-document body that `source` or `.` runs is code.
  "source /dev/stdin <<'EOF'\nrm -rf /tmp/v\nEOF",
  ". /dev/stdin <<'EOF'\nrm -rf /tmp/v\nEOF",
];

/**
 * Text a shell runs, which the guard reads as code: a process substitution a shell reads, a `case` block piped to a
 * shell, the lines after an arithmetic `<<` (a shift, not a here-document), and an assigning `${…:=…}` in an expanded
 * body or a double-quoted argument.
 */
const SHELL_FED_DATA = [
  "bash <(cat <<'EOF'\nrm -rf /tmp/v\nEOF\n)",
  "sh <(echo 'rm -rf /tmp/v')",
  "source <(cat <<'EOF'\nrm -rf /tmp/v\nEOF\n)",
  "case x in x) cat <<'EOF'\nrm -rf /tmp/v\nEOF\n;; esac | sh",
  "case x in x) echo 'rm -rf /tmp/v' ;; esac | bash",
  "(( 1 << true )); cat <<':'\nx\n:\nrm -rf /tmp/v\ntrue",
  "S=; cat > n.txt & <<EOF\n${S:=-r}\nEOF\nrm -f $S zz",
  'S=; echo "${S:=-r}"; (echo ok); rm -f $S zz',
  "S=; : <<EOF\n${S:=-r}\nEOF\n(echo ok)\nrm -f $S zz",
  'S=; echo "${!r:=-r}"; rm -f $S zz',
  'S=; echo "${S=-r}"; (echo ok); rm -f $S zz',
  // A default with a space, a substitution or quotes in it sets the name too.
  'S=; echo "${S:=$(echo -r)}"; (echo ok); rm -f $S zz',
  'S=; echo "${S:=-r -v}"; (echo ok); rm -f $S zz',
  'S=; echo "${S:=$(echo -r)}"; rm -f $S zz',
  "S=; : <<EOF\n${S:=-r -v}\nEOF\n(echo ok)\nrm -f $S zz",
  'S=; echo "${S:="-r"}"; rm -f $S zz',
  // `=` sets only an unset name; the guard reads it like `:=` and does not work out which applies.
  'S=; echo "${S=-r -v}"; (echo ok); rm -f $S zz',
  // So does one behind a subscript; an indirect one can set any name.
  'T=; i=0; echo "${T[$i]:=-r -v}"; (echo ok); rm -f $T zz',
  'S=; echo "${!r:=-r -v}"; (echo ok); rm -f $S zz',
  "S=; : <<EOF\n${!r:=-r -v}\nEOF\n(echo ok)\nrm -f $S zz",
  // The rule for an indirect name: it can set any name, so no name on the line is pinned, `LOG` included.
  'LOG=/tmp/a.log; for v in A B; do : "${!v:=not set}"; done; rm -f "$LOG"',
  // A substitution in the subscript is code.
  'echo "${T[$(rm -rf /tmp/v)]:=a b}"',
];

/** Ordinary lines beside those shapes that still run with no confirm. */
const SHELL_FED_NEIGHBOURS_THAT_PASS = [
  "cat > notes.md <<'EOF'\nrm -rf is dangerous\nEOF",
  "diff <(cat <<'EOF'\nrm -rf /tmp/v\nEOF\n) b.txt",
  "cat <(echo 'rm -rf /tmp/v')",
  "diff <(sort a) <(sort b)",
  "case $1 in start) cat > run.txt <<'EOF'\nrm -rf is noted here\nEOF\n;; esac",
  "case $1 in a) echo 'rm -rf x' ;; esac",
  "case $x in a) echo one;; b) echo two;; esac",
  "(( n = 1 << 3 )); echo $n",
  "((x=1<<2)); cat <<'EOF'\nrm -rf is text\nEOF",
  "(( 1 << true )); cat <<':'\nrm -rf /tmp/v\n:",
  'echo "${HOME:-/tmp} rm -rf is text"',
  'echo "${X:=a}"; (echo ok); rm -f /tmp/a.txt',
  "cat > cfg.sh <<EOF\nDIR=${DIR:=/srv}\nEOF\n(echo ok); rm -f /tmp/a.txt",
  'git commit -m "note ${X:=y} about rm -rf"',
  // Defaults that hold ordinary text.
  "echo \"${A:=$(echo 'rm -rf note')}\"",
  "cat > n.md <<EOF\n${A:=$(echo 'rm -rf note')}\nEOF",
  'echo "${A:=rm -rf /tmp/v}"',
  // A default sets only its own name; another name keeps its plain value.
  'LOG=/tmp/a.log; echo "${MSG:=not set}"; (echo ok); rm -f "$LOG"',
  'LOG=/tmp/a.log; printf "${MSG:=not set}"; (echo ok); rm -f "$LOG"',
  'LOG=/tmp/a.log; cat > t.txt <<EOF\n${TITLE:=My app}\nEOF\n(echo ok); rm -f "$LOG"',
  'LOG=/tmp/a.log; i=0; cat > t.txt <<EOF\n${T[$i]:=My app}\nEOF\n(echo ok); rm -f "$LOG"',
];

/**
 * mai, December 2026: plain clean-up of `$$` files was held when the line also
 * ran a builtin that can set names, or named `IFS`. Neither can turn such a
 * word into a flag unless a `-` follows the `$$`.
 */
const PID_FILES_THAT_PASS = [
  "while read -r p; do echo $p; done < /tmp/h.$$; rm -f /tmp/h.$$",
  "export A=1; ls > /tmp/.ids-before-$$; rm -f /tmp/.ids-before-$$ /tmp/.ids-after-$$",
  "IFS=,; rm -f /tmp/h.$$",
  "IFS=0123456789; rm -f /tmp/h.$$ /tmp/$$.log",
  "bash -c 'rm -f /tmp/h.$$'",
];

/** An `IFS` of digits splits `/tmp/$$-r` into `/tmp/` and `-r`, and a real `-r` counts wherever it stands. */
const PID_FILES_THAT_ASK = [
  "read -r IFS < seps; rm -f /tmp/$$-r zz",
  "read -r x < list; rm -f /tmp/$$-r zz",
  "IFS=0; rm -f /tmp/a.$$.$$-r zz",
  "read -r x < list; rm -f /tmp/h.$$ -r",
  "read -r x < list; rm -f /tmp/h.$$ $x",
  "read -r x < list; rm -f /tmp/h.$$$x",
  "read -r x < list; rm -rf /tmp/h.$$",
];

/** Deletes with no `-r` that were held as recursive (mai, December 2026), paths made generic. */
const PLAIN_DELETES_THAT_PASS = [
  // A name built from names the line pins.
  [
    "set -e",
    "A=/srv/ws/records",
    "C=$A/repos/notes",
    "D=team-1/inbox",
    "git -C $C status -sb | head -8",
    "cp $C/$D/a.md /srv/clones/$D/",
    "rm $C/$D/a.md",
    'git -C $C commit -qm "inbox: moved a note" -- $D/a.md',
  ].join("\n"),
  "A=/srv/x; B=${A}/y; rm -f $B/z.log",
  // A brace list behind a fixed path.
  "rm -f /tmp/{a,b}.txt",
  "rm -f ./out/{a,-r}.txt",
  "D=/srv/x; rm -f $D/{a,b}.txt",
  // One quoted name is one word: a flag or a file, never both.
  'rm "$f"',
  'for f in a b; do rm "$f"; done',
  'while read -r f; do rm "${f}"; done < list',
  '/usr/local/bin/tool; rm "$f"',
  // Without `-f` this holds for a `mktemp` name too; `rm -f "$T"` asks (DECIDED_TO_ASK).
  'T=$(mktemp); rm "$T"',
];

/** The real recursive deletes beside them, and the words that could be one. */
const PLAIN_DELETE_NEIGHBOURS_THAT_ASK = [
  "A=-r; C=$A; rm -f $C zz",
  "A=-; C=${A}r; rm -f $C zz",
  "C=$A/x; rm -f $C zz",
  "C=$A; A=/srv/x; rm -f $C zz",
  "A=/srv/x; read -r A < list; C=$A; rm -f $C zz",
  "A=/srv/x; C=$A; C=-r; rm -f $C zz",
  "A=/srv/x; C=$A/y; rm -rf $C",
  // A name built from itself, or two levels deep, is not followed.
  "C=$C/x; rm -f $C zz",
  "A=$B; B=$A; rm -f $B zz",
  "A=/srv/x; B=$A; C=$B; rm -f $C zz",
  "rm -rf /tmp/{a,b}",
  "rm -f /tmp/{a,b} -r",
  "rm -f {a,-r} zz",
  "rm -f x{a,b} $X",
  "D=-r; rm -f $D{,x} zz",
  "D=/srv/x; rm -f $D{a,b} zz",
  "rm -f $X/{a,b}",
  "rm -f /tmp/{a,$X}",
  'rm "$f" zz',
  'rm -f "$f"',
  'rm -r "$f"',
  'rm "$@"',
  'rm "${f[@]}"',
  "rm $f",
  'ls | xargs rm "$f"',
  'ssh h rm "$f"',
  'eval rm "$f"',
  'bash -c "rm \\"$f\\""',
  'bash <<EOF\nrm "$f"\nEOF',
  // A name reference makes one quoted name several words.
  "a=(-rf zz); declare -n f='a[@]'; rm \"$f\"",
  'source env.sh; rm "$f"',
  '. ./env.sh; rm "$f"',
  "a=(-rf zz); d=declare; $d -n f='a[@]'; rm \"$f\"",
  "a=(-rf zz); d=declare; command $d -n f='a[@]'; rm \"$f\"",
  'a=(-rf zz); trap "$t" DEBUG; rm "$f"',
];

/**
 * mai, December 2026: the `rm` of `docker image rm $(cat img)` or `git rm $f`
 * was read as the `rm` program. Paths made generic.
 */
const RM_SUBCOMMANDS_THAT_PASS = [
  "docker image rm $(cat img)",
  "for id in a b; do docker image rm $id 2>&1 | tail -2; done",
  "c=$(docker create img); docker cp $c:/a.txt .; docker rm $c",
  "docker rm -f $c",
  "docker-compose rm $svc",
  "sudo docker volume rm $v",
  "podman container rm $c",
  "ssh h 'docker rm $c'",
  "d=$(cat where); cat >> $d/a.md <<'E'\nseen again\nE\ngit rm -q $d/b.md\ngit commit -qm 'fold b into a' -- $d",
  "git -C $r rm -q --cached $d/a.md",
  "git --no-pager -c core.quotepath=off rm $f",
];

/** An `rm` that is the program after all: behind a user, an unset name or a container named after one of those. */
const RM_SUBCOMMAND_NEIGHBOURS_THAT_ASK = [
  "sudo -u git rm -f $X zz",
  "env -u git rm -f $X zz",
  "docker exec git rm -f $X zz",
  "docker exec docker rm -f $X zz",
  "docker rm $c; rm -f $X zz",
  "git rm $f && rm -f $X zz",
  "docker image rm $(rm -rf zz)",
  "docker image rm $(rm -f $X zz)",
  // Recursive and forced as written still asks.
  "git rm -rf $d",
];

/** A quoted here-document beside `rm "$f"` is passed on as it is, so `"$f"` stays one word (mai, December 2026). */
const QUOTED_HEREDOCS_THAT_PASS = [
  "python3 - <<'PY'\nprint('ok')\nPY\nrm \"$f\"",
  // Words of the body are no builtins of the line's.
  "python3 - <<'PY'\n# the local function to complete\nPY\nrm \"$f\"",
  "bash <<'EOF'\nrm \"$f\"\nEOF",
];

/** Here-documents that can change what `"$f"` is, and the arguments that ask with or without one. */
const HEREDOC_NEIGHBOURS_THAT_ASK = [
  "python3 - <<'PY'\nprint('ok')\nPY\nrm -f \"$f\"",
  "python3 - <<'PY'\nprint('ok')\nPY\nrm $f",
  'bash <<-EOF\n\trm "$f"\nEOF',
  'bash <<< "rm \\"$f\\""',
  "bash <<'EOF'\na=(-rf zz); declare -n f='a[@]'; rm \"$f\"\nEOF",
];

/** Two lines of mai, 2026-12-23, paths made generic: neither shows a recursive forced delete, and both still ask. */
const SCRIPT_CHECK_LINES = [
  'cd /srv/x && T=$(mktemp -d) && awk -v d="$T" \'/^ *```bash$/{f=1;n++;next} f && /^ *```$/{f=0} f{sub(/^   /,""); print > (d "/b" n ".sh")}\' day.md; for n in look notice; do awk -v t="cat > ~/k/$n.js <<\'JS\'" \'$0==t{f=1;next} f&&$0=="JS"{exit} f\' day.md > "$T/$n.js"; done; rm -f "$T"/b*.sh "$T"/*.js; rmdir "$T"',
  'cd /srv/x && T=$(mktemp -d) && awk -v d="$T" \'/^ *```bash$/{f=1;n++;next} f && /^ *```$/{f=0} f{sub(/^   /,""); print > (d "/b" n ".sh")}\' day.md; for f in $T/b*.sh; do bash -n "$f" || echo "$(basename $f)"; done; rm -r "$T"',
];

describe("a recursive forced delete, for the agent-confirm gate", () => {
  it("does not read the mai lookup as a delete, the loose scan included", () => {
    expect(looselyDeletesRecursively(WEB_LOOKUP)).toBe(false);
    expect(judged(WEB_LOOKUP)).toEqual({ parsed: false, refused: false });
  });

  it("does not read the T-f4873d700b4d read-only listings as deletes in the loose scan directly", () => {
    const foldReadOnly =
      'cd /home/user/.1p; sqlite3 -readonly 1p.db "pragma table_info(memory_accounts);" | cut -d\'|\' -f2 | paste -sd\' \'; sqlite3 -readonly 1p.db "select * from memory_accounts;" | cut -c1-200 | head; echo ---; for d in workspaces/main/fold workspaces/main-mem workspaces/mem-main workspaces/main/memories/shared-notes; do echo "$d -> $(readlink -f $d) files=$(find -L $d -type f 2>/dev/null | wc -l) bytes=$(du -sbL $d 2>/dev/null | cut -f1) newest=$(find -L $d -type f -printf \'%TF\\n\' 2>/dev/null | sort | tail -1)"; done; ls workspaces/main/.1p; cat workspaces/main/.1p/workspace-state.json 2>/dev/null | python3 -c \'import json,sys; d=json.load(sys.stdin); print({k:v for k,v in d.items() if "mem" in k.lower() or "engram" in k.lower()})\' 2>&1 | head -5';
    const backupReadOnly =
      "cd /home/user/backups; echo '== exact apparent bytes per set'; tot=0; for d in roll-*; do b=$(find \"$d\" -type f -printf '%s\\n' | awk '{s+=$1}END{print s}'); echo \"$d $b\"; tot=$((tot+b)); done; echo \"TOTAL_8_sets_bytes=$tot\"; echo '== tools'; for t in sqlite3 python3 rsync jq sha256sum flock lsof findmnt; do printf '%s=%s ' $t \"$(command -v $t || echo MISSING)\"; done; echo; python3 -c 'import sqlite3;print(\"py-sqlite\",sqlite3.sqlite_version)'; echo '== deploy lock'; ls -l --time-style=long-iso /tmp/player-one-deploy-host.lock; (command -v lsof >/dev/null && sudo -n lsof /tmp/player-one-deploy-host.lock 2>/dev/null | head -3); echo '== smb.conf share paths'; sudo -n grep -nE '^\\[|^\\s*path' /etc/samba/smb.conf 2>&1 | head -20; echo '== exports'; sudo -n cat /etc/exports 2>&1 | grep -v '^#' | head -3";

    expect(looselyDeletesRecursively(foldReadOnly)).toBe(false);
    expect(looselyDeletesRecursively(backupReadOnly)).toBe(false);
    // Piped shell execution with an unpinned rm argument stays caught by the loose scan.
    expect(looselyDeletesRecursively("echo 'rm -f $X /tmp/victim' | sh")).toBe(true);
    expect(looselyDeletesRecursively("(echo 'rm -f $X /tmp/victim'; echo ok) | sh")).toBe(true);
    expect(looselyDeletesRecursively("(echo 'rm -f $X /tmp/victim') 2>&1 | sh")).toBe(true);
    expect(looselyDeletesRecursively("{ echo 'rm -f $X /tmp/victim'; } | sh")).toBe(true);
    expect(looselyDeletesRecursively("for d in a; do echo 'rm -f $X /tmp/victim'; done | sh")).toBe(true);
    // Full gate now routes `docker exec ... sh -c` into the loose scan too (T-1214-exec-guard-wrapper-gaps).
    expect(looselyDeletesRecursively("docker exec -i c sh -c 'rm -f $X /tmp/victim'")).toBe(true);
    expect(judged("docker exec -i c sh -c 'rm -f $X /tmp/victim'")).toEqual({
      parsed: true,
      refused: true,
    });
  });

  it("holds common container, su/runuser, flock -c, and attached here-string wrappers without false holds (T-1214-exec-guard-wrapper-gaps)", () => {
    const heldWrappers = [
      "docker exec c sh -c 'rm -rf /tmp/victim'",
      'docker exec -i c bash -lc "cd /x && rm -rf build"',
      "docker exec c \"sh\" -c 'rm -rf /tmp/victim'",
      "docker exec c sh -c 'r=rm; $r -rf /tmp/victim'",
      "docker exec -u root -w /app c sh -c 'rm -rf /tmp/victim'",
      'for d in a b; do docker exec c sh -c "rm -rf $d"; done',
      "docker compose -f compose.yml exec -T web sh -c 'rm -rf /tmp/victim'",
      "docker-compose exec web sh -c 'rm -rf /tmp/victim'",
      'docker-compose -f compose.yml exec -T web bash -lc "rm -rf /tmp/victim"',
      "docker container exec c sh -c 'rm -rf /tmp/victim'",
      "podman exec -it c bash -c 'rm -rf /tmp/victim'",
      "kubectl exec pod -- sh -c 'rm -rf /tmp/victim'",
      "kubectl -n prod exec -it pod -c app -- bash -lc 'rm -rf /tmp/victim'",
      "kubectl exec -f pod.yaml -- sh -c 'rm -rf /tmp/victim'",
      "kubectl exec -it pod sh -c 'rm -rf /tmp/victim'",
      "kubectl exec pod -- sh -c 'r=rm; $r -rf /tmp/victim'",
      "su -c 'rm -rf /tmp/victim'",
      "su - root -c 'rm -rf /tmp/victim'",
      "su --command='rm -rf /tmp/victim' root",
      "su -c 'r=rm; $r -rf /tmp/victim'",
      "echo 'rm -rf /tmp/victim' | su root",
      "runuser -u x -- sh -c 'rm -rf /tmp/victim'",
      "runuser -u x rm -rf /tmp/victim",
      "runuser -l root -c 'rm -rf /tmp/victim'",
      "runuser -u x -c 'r=rm; $r -rf /tmp/victim'",
      "runuser --command='rm -rf /tmp/victim' root",
      "flock /tmp/l -c 'rm -rf /tmp/victim'",
      "flock -n /tmp/l --command 'rm -rf /tmp/victim'",
      "flock /tmp/l --command='rm -rf /tmp/victim'",
      "flock -c 'rm -rf /tmp/victim' /tmp/l",
      "flock /tmp/l -c 'r=rm; $r -rf /tmp/victim'",
      'bash <<<"rm -rf /tmp/victim"',
      "sh <<<'rm -rf /tmp/victim'",
      'bash<<<"rm -rf /tmp/victim"',
      'cat <<<"rm -rf /tmp/victim" | sh',
      'bash <<<"r=rm; \\$r -rf /tmp/victim"',
      "read -r c <<<'rm -rf /tmp/victim'; $c",
    ];
    for (const command of heldWrappers) {
      expect(judged(command), command).toEqual({ parsed: true, refused: true });
      expect(looselyDeletesRecursively(command), `loose: ${command}`).toBe(true);
    }

    const safeWrappers = [
      "docker exec c echo 'rm -rf is dangerous'",
      "docker-compose exec web echo 'rm -rf x'",
      "docker-compose ps",
      "docker container exec c echo 'rm -rf x'",
      "docker exec c find /x -type f -printf '%s\\n'",
      "docker ps --filter 'name=rm -rf'",
      'docker commit -m "avoid rm -rf" c img',
      "kubectl exec pod -- echo 'rm -rf is dangerous'",
      "kubectl exec -n prod pod -c app -- ls -la",
      "kubectl get pods -l app=foo",
      "su -c 'ls -la /tmp'",
      "su --command='ls -la /tmp' root",
      "su - postgres -c 'psql -c \"SELECT 1\"'",
      "runuser -u x -- echo 'rm -rf is dangerous'",
      "runuser -l root -c 'ls -la'",
      "echo 'rm -rf safe' | runuser -u x -- cat",
      "flock /tmp/l echo 'rm -rf is dangerous'",
      "flock -n /tmp/l -c 'echo ok'",
      "flock --conflict-exit-code 1 /tmp/l echo 'rm -rf safe'",
      'bash <<<"ls -la /tmp"',
      'rm -r <<<"-f" build',
    ];
    for (const command of safeWrappers) {
      expect(judged(command), command).toEqual({ parsed: false, refused: false });
      expect(looselyDeletesRecursively(command), `loose: ${command}`).toBe(false);
    }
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

  it.each(DATA_THAT_RUNS)("flags %j, where the text runs", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it.each(OPS_PLAIN_DELETES)("does not flag Ops' plain delete %j (mai, 2026-12-18)", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each([
    // Until 2026-12-18 these were in MUST_FLAG (#836); after a literal `--` no
    // word is an option, so an expansion there can never add `-r` or `-f`.
    "rm -f -- $X",
    "rm -- $X",
    'rm -r -- "$g"',
    'rm -r -- "$g" -f',
    "rm -f -- $X -r",
    "D=--; rm -f $D $X",
  ])("does not flag %j: after a literal `--` nothing is a flag", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each(OPS_NEIGHBOURS_THAT_ASK)("still flags %j beside Ops' plain deletes", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it("keeps an unquoted here-document body counting as the shell's: `${S:=-r}` in it assigns", () => {
    // Bash expands the body in the current shell when a builtin reads it, so
    // `S` is `-r` at the rm (`rm -f -r zz`). Both readings: the loose reading
    // keeps an assigning `${…:=…}` unblanked.
    const held = { parsed: true, refused: true };
    expect(judged("S=; : <<EOF\n${S:=-r}\nEOF\nrm -f $S zz")).toEqual(held);
    expect(judged("S=/srv/x; true <<EOF\n${S:=-r}\nEOF\nrm -f $S zz")).toEqual(held);
    // An external program's body is expanded in its child, so `S` stays as it
    // was; held all the same (a conservative hold).
    expect(judged("S=; cat > /tmp/n.txt <<EOF\n${S:=-r}\nEOF\nrm -f $S zz")).toEqual(held);
    // `${IFS:=x}` in an unquoted body sets an empty IFS to `x`, so `$S`
    // splits into `/tmp/` and `-r` (`rm -f /tmp/ -r zz`).
    expect(judged("S=/tmp/x-r; : <<EOF\n${IFS:=x}\nEOF\nrm -f $S zz").parsed).toBe(true);
  });

  it.each(SHELL_FED_DATA)("flags %j, where text the guard read as data reaches a shell", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it.each(SHELL_FED_NEIGHBOURS_THAT_PASS)("does not flag %j beside the shell-fed shapes", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each(PID_FILES_THAT_PASS)("does not flag %j: a `$$` path is no flag, whatever else the line runs", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each(PID_FILES_THAT_ASK)("still flags %j beside the `$$` files", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it.each([
    ["rm -rf build", "recursive forced delete", "recursive forced delete"],
    ["bash -c 'rm -r -f build'", "recursive forced delete", "recursive forced delete"],
    [
      "a=$(mktemp); b=$(mktemp); rm -f $a $b",
      "delete that may be recursive and forced",
      "delete in a line that could not be read in full",
    ],
  ])("calls %j recursive only when the line shows it", (command, parsed, refused) => {
    const segments = analyzeCompleteShellCommand({ command, cwd: "/tmp", env: {}, platform: "linux" });
    expect(segments).not.toBeNull();
    expect(RECURSIVE_FORCE_DELETE.labelOf({ command, segments })).toBe(parsed);
    expect(RECURSIVE_FORCE_DELETE.labelOf({ command, segments: null })).toBe(refused);
  });

  it.each(PLAIN_DELETES_THAT_PASS)("does not flag %j: nothing in it can be a flag", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each(PLAIN_DELETE_NEIGHBOURS_THAT_ASK)("still flags %j beside the plain deletes", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it.each(RM_SUBCOMMANDS_THAT_PASS)("does not flag %j: the `rm` is another program's subcommand", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each(RM_SUBCOMMAND_NEIGHBOURS_THAT_ASK)("still flags %j beside other programs' `rm`", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it.each(QUOTED_HEREDOCS_THAT_PASS)("does not flag %j: a quoted here-document changes no name", (command) => {
    expect(judged(command)).toEqual({ parsed: false, refused: false });
  });

  it.each(HEREDOC_NEIGHBOURS_THAT_ASK)("still flags %j beside the quoted here-documents", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it("reads the rm a container runs as rm, whatever the image is called", () => {
    expect(looselyDeletesRecursively("docker run --rm docker rm -f $X zz")).toBe(true);
    expect(looselyDeletesRecursively("docker run --rm img git rm -f $X zz")).toBe(true);
  });

  it.each(SCRIPT_CHECK_LINES)("asks about %j without calling it recursive and forced", (command) => {
    const line = { command, segments: null };
    expect(RECURSIVE_FORCE_DELETE.matches(line)).toBe(true);
    expect(RECURSIVE_FORCE_DELETE.labelOf(line)).toBe("delete in a line that could not be read in full");
  });

  it.each(DECIDED_TO_ASK)("still flags %j (operator decisions, 2026-10-30)", (command) => {
    expect(judged(command)).toEqual({ parsed: true, refused: true });
  });

  it("keeps bare `~` and `~user/` held on the refused path (T-1210)", () => {
    expect(judged("rm -f ~ zz")).toEqual({ parsed: false, refused: true });
    expect(judged("HOME=-r; rm -f ~ zz")).toEqual({ parsed: false, refused: true });
    expect(judged("rm -f ~other/x")).toEqual({ parsed: false, refused: true });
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

  it("takes no `./...` of another program for a target, nor calls the line recursive (mai, 2026-12-16)", () => {
    const command = "B=$(mktemp -d); $B/govulncheck ./...; rm -f $B/govulncheck; rmdir $B";
    expect(operandsOf(command).refs.map((ref) => ref.word)).toEqual(["$B/govulncheck"]);
    const segments = analyzeCompleteShellCommand({ command, cwd: "/w", env: {}, platform: "linux" });
    expect(RECURSIVE_FORCE_DELETE.labelOf({ command, segments })).toBe("delete that may be recursive and forced");
  });

  it("takes no argument of `docker rm` or `git rm` for a target of the delete beside it", () => {
    const scan = operandsOf("docker rm $c; git rm $f; rm -rf build");
    expect(scan.refs.map((ref) => ref.word)).toEqual(["build"]);
    expect(scan.unresolved).toEqual([]);
  });

  it("lists the operands of the rm a launcher runs, not of a launcher option named rm", () => {
    const scan = operandsOf("env -u rm -- rm -rf /tmp/v");
    expect(scan.refs.map((ref) => ref.word)).toEqual(["/tmp/v"]);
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

  it("handles prototype-named programs without crashing or escalating inert arguments, while keeping real commands identical (T-1213)", () => {
    for (const cmd of [
      "constructor -v",
      "./constructor --help",
      "constructor.exe -f foo",
      "__proto__ -x bar",
      "Constructor -rf build",
      "constructor $arg",
      'constructor bash -c "echo hi"',
    ]) {
      expect(() => judged(cmd), cmd).not.toThrow();
      expect(judged(cmd), cmd).toEqual({ parsed: false, refused: false });
    }
    // Real commands keep identical decisions.
    for (const cmd of [
      "rm -rf build",
      'bash -c "rm -rf build"',
      "env FOO=1 rm -rf build",
      "sudo rm -rf build",
      "nohup rm -rf build",
    ]) {
      expect(judged(cmd), cmd).toEqual({ parsed: true, refused: true });
    }
  });
});
